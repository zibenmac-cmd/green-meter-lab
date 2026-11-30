"""One-step field calibration for empty/standby baseline and known active loads."""
import copy
from pathlib import Path
import shutil
import socket
import time

from .config import DEFAULT_NETWORK, device_target, load, number
from .network import config_lock, write_config
from .protocol import Decoder, Frame, measure, raw_frame_stats


def frames_from_bin(path, points=128):
    decoder = Decoder(points=points)
    frames = []
    with Path(path).open("rb") as source:
        while chunk := source.read(4096):
            frames.extend(item for item in decoder.feed(chunk) if isinstance(item, Frame))
    return frames, None


def frames_from_tcp(target, seconds=5.0):
    number(seconds, 1.0, 60.0, "calibration seconds")
    if not target["host"]:
        raise ValueError("设备尚未配置连接 IP")
    decoder = Decoder(points=target.get("points_per_channel", 128))
    frames = []
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as client:
        if target.get("source_ip"):
            client.bind((target["source_ip"], 0))
        client.settimeout(5.0)
        client.connect((target["host"], target["port"]))
        if target.get("start_data_on_connect"):
            client.sendall(b"#")
        client.settimeout(0.25)
        began = time.monotonic()
        deadline = began + seconds
        while time.monotonic() < deadline:
            try:
                chunk = client.recv(65536)
                if not chunk:
                    break
                frames.extend(item for item in decoder.feed(chunk) if isinstance(item, Frame))
            except socket.timeout:
                continue
        elapsed = max(0.001, time.monotonic() - began)
    return frames, elapsed


def solve_calibration(current, frames, *, empty=False, watts=None, volts=None, amps=None):
    if bool(empty) == (watts is not None):
        raise ValueError("请选择 --empty（空载/待机测底噪）或 --watts <有功功率W>（接已知负载标定）之一")
    stats = []
    for frame in frames:
        try:
            stats.append(raw_frame_stats(frame))
        except ValueError:
            continue
    if len(stats) < 10:
        raise ValueError(f"有效波形帧不足（仅 {len(stats)} 帧，至少需 10 帧）")
    n = len(stats)
    mean_v = sum(s["mean_v"] for s in stats) / n
    mean_i = sum(s["mean_i"] for s in stats) / n
    v_adc_rms = sum(s["v_adc_rms"] for s in stats) / n
    i_adc_rms = sum(s["i_adc_rms"] for s in stats) / n
    vi_adc_mean = sum(s["vi_adc_mean"] for s in stats) / n

    updated = copy.deepcopy(current)
    updated["remove_dc"] = True
    updated["voltage_offset"] = 0.0
    updated["current_offset"] = 0.0

    if volts is not None:
        number(volts, 50.0, 400.0, "reference voltage")
        updated["voltage_scale"] = round(volts / v_adc_rms, 8)

    if empty:
        raw_idle_w = vi_adc_mean * updated["voltage_scale"] * updated["current_scale"] * updated["current_sign"]
        updated["negative_clamp_w"] = round(max(2.0, min(25.0, abs(raw_idle_w) * 3.0 + 2.0)), 2)
    else:
        number(watts, 5.0, 20000.0, "reference active power")
        if abs(vi_adc_mean) <= 1.0 or i_adc_rms <= 0.5:
            raise ValueError("电流交流信号过小，请确认待标定负载已开启且功率稳定")
        updated["current_sign"] = 1 if vi_adc_mean >= 0 else -1
        updated["current_scale"] = round(watts / (abs(vi_adc_mean) * updated["voltage_scale"]), 8)
        vrms = v_adc_rms * updated["voltage_scale"]
        irms = i_adc_rms * updated["current_scale"]
        pf = watts / (vrms * irms) if vrms * irms > 1e-9 else 0.0
        if not 0.15 <= pf <= 1.05:
            raise ValueError(f"推算功率因数异常（{pf:.3f}），请先用 --volts 校准电压并确认负载稳定")
        if amps is not None:
            number(amps, 0.02, 100.0, "reference current")

    def summarize(cal):
        measured = []
        for frame in frames:
            try:
                measured.append(measure(frame, cal))
            except ValueError:
                continue
        if not measured:
            return None
        m = len(measured)
        v = sum(x["voltage_v"] for x in measured) / m
        i = sum(x["current_a"] for x in measured) / m
        p = sum(x["power_w"] for x in measured) / m
        return {"voltage_v": round(v, 2), "current_a": round(i, 4), "power_w": round(p, 2),
                "power_factor": round(min(1.0, p / (v * i)), 4) if v * i > 1e-9 else None}

    after = summarize(updated)
    report = {
        "valid_frames": n,
        "mode": "empty_baseline" if empty else "known_load",
        "observed_dc_offset_adc": {"voltage": round(mean_v, 3), "current": round(mean_i, 3)},
        "before": summarize(current),
        "after": after,
        "calibration": updated,
    }
    if amps is not None and after:
        report["reference_amps_diff_pct"] = round((after["current_a"] - amps) / amps * 100.0, 2)
    return report


def run_calibration(config_path, *, device_id="", seconds=5.0, bin_path=None,
                    empty=False, watts=None, volts=None, amps=None, save=False, confirm=False):
    config_path = Path(config_path)
    config = load(config_path)
    devices = config["devices"]
    device = next((d for d in devices if d["id"] == (device_id or devices[0]["id"])), None)
    if device is None:
        raise ValueError("找不到指定的设备编号")
    pts = device.get("points_per_channel", 128)
    if bin_path is not None:
        frames, elapsed = frames_from_bin(bin_path, points=pts)
    else:
        target = device_target(device, config.get("network", DEFAULT_NETWORK))
        frames, elapsed = frames_from_tcp(target, seconds=seconds)

    report = solve_calibration(device["calibration"], frames, empty=empty, watts=watts, volts=volts, amps=amps)
    report["device_id"] = device["id"]
    if elapsed is not None:
        observed_hz = round(report["valid_frames"] * pts / elapsed)
        configured_hz = device["sample_rate_configured"]
        rate_ratio = observed_hz / configured_hz if configured_hz else 0.0
        report["observed_sample_rate_hz"] = observed_hz
        report["configured_sample_rate_hz"] = configured_hz
        if confirm and watts is not None:
            report["calibration"]["confirmed"] = True
            report["calibration"]["freshness_verified"] = True
            if 0.85 <= rate_ratio <= 1.15:
                report["calibration"]["sample_rate_verified"] = True
    elif confirm:
        raise ValueError("--confirm 需要连接真实插座实时采样，不能仅凭离线 BIN 文件确认")

    report["saved"] = False
    if save:
        with config_lock(config_path):
            fresh = load(config_path)
            target_dev = next((d for d in fresh["devices"] if d["id"] == device["id"]), None)
            if target_dev is None:
                raise ValueError("配置文件中的设备编号已变更")
            target_dev["calibration"] = report["calibration"]
            backup = config_path.with_suffix(f".json.backup-{int(time.time())}")
            shutil.copyfile(config_path, backup)
            write_config(config_path, fresh)
            report["saved"] = True
            report["backup"] = str(backup)
    return report
