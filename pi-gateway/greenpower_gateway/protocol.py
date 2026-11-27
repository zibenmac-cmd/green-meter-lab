"""Observed socket128 protocol; checksum validation is not device authentication."""
from dataclasses import dataclass
import ipaddress
import math
import re
import struct

HEADER = b"\x68\x00\x02"
FRAME_BYTES = 518
NETWORK_QUERIES = {"query-config": "ifconfig", "query-mode": "mode:?", "query-role": "char:?"}
NETWORK_SETTINGS = ("mode", "char", "conn", "pwd", "ip", "gate", "mask", "port")


def network_setting(field, value):
    """YS8000 manual 1.1. Never concatenate multiple instructions."""
    if field not in NETWORK_SETTINGS or not isinstance(value, str) or not value.isprintable():
        raise ValueError("不支持的插座网络配置")
    if field == "mode" and value not in ("0", "1"):
        raise ValueError("Wi-Fi 模式只能为 0（热点）或 1（终端）")
    if field == "char" and value != "1":
        raise ValueError("本项目使用 TCP 服务器角色 char:1")
    if field == "conn" and not 1 <= len(value.encode("utf-8")) <= 32:
        raise ValueError("Wi-Fi 名称需为 1–32 字节")
    if field == "pwd" and (not 8 <= len(value) <= 63 or not value.isascii()):
        raise ValueError("Wi-Fi 密码需为 8–63 个可打印 ASCII 字符")
    if field in ("ip", "gate"):
        value = str(ipaddress.IPv4Address(value))
    if field == "mask":
        value = str(ipaddress.IPv4Network("0.0.0.0/"+value).netmask)
    if field == "port":
        if not value.isascii() or not value.isdecimal() or len(value) > 5 or not 1 <= int(value) <= 65535:
            raise ValueError("TCP 端口必须是 1–65535")
        value = str(int(value))
    return (field+":"+value).encode("utf-8")


def network_reply(reply):
    """Summarize only recognized non-secret fields; firmware replies vary."""
    text = reply.decode("ascii", errors="replace")
    values = {}
    for line in text.splitlines():
        match = re.fullmatch(r"\s*(mode|char)\s*[:=]\s*([01])\s*", line, flags=re.IGNORECASE)
        if match:
            values[match[1].lower()] = int(match[2])
    return values


@dataclass(frozen=True)
class Frame:
    voltage: tuple
    current: tuple


@dataclass(frozen=True)
class Gap:
    discarded: int
    failures: int = 0


class Decoder:
    """Preserve the order of frames and loss boundaries in fragmented TCP streams."""
    def __init__(self):
        self.buffer = bytearray()
        self.good = self.bad = self.discarded = 0

    def feed(self, data):
        self.buffer.extend(data)
        if len(self.buffer) > 1_048_576:
            n = len(self.buffer)
            self.buffer.clear()
            self.discarded += n
            self.bad += 1
            return [Gap(n, 1)]
        result, cursor, skipped, failures = [], 0, 0, 0
        while len(self.buffer) - cursor >= 3:
            if self.buffer[cursor:cursor + 3] != HEADER:
                cursor += 1
                skipped += 1
                continue
            if len(self.buffer) - cursor < FRAME_BYTES:
                break
            packet = self.buffer[cursor:cursor + FRAME_BYTES]
            words = struct.unpack("<256h", packet[3:515])
            expected = (512 + sum(x & 65535 for x in words)) & 65535
            if packet[-1] != 0x11 or struct.unpack("<H", packet[515:517])[0] != expected:
                cursor += 1
                skipped += 1
                failures += 1
                continue
            if skipped:
                result.append(Gap(skipped, failures))
                self.discarded += skipped
                self.bad += failures
                skipped = failures = 0
            result.append(Frame(words[:128], words[128:]))
            self.good += 1
            cursor += FRAME_BYTES
        if skipped:
            result.append(Gap(skipped, failures))
            self.discarded += skipped
            self.bad += failures
        if cursor:
            del self.buffer[:cursor]
        return result


def encode_fixture(voltage, current):
    """Test fixture helper, never a device control command."""
    if len(voltage) != 128 or len(current) != 128:
        raise ValueError("128 samples per channel required")
    words = tuple(voltage) + tuple(current)
    return HEADER + struct.pack("<256h", *words) + struct.pack("<H", (512 + sum(words)) & 65535) + b"\x11"


def raw_frame_stats(frame):
    """Per-cycle AC statistics for 128-point socket128 frames (1 cycle at 50 Hz / 6400 Hz)."""
    if any(abs(x) >= 32760 for x in frame.voltage + frame.current):
        raise ValueError("ADC clipping")
    mean_v = sum(frame.voltage) / 128
    mean_i = sum(frame.current) / 128
    ac_v = [x - mean_v for x in frame.voltage]
    ac_i = [x - mean_i for x in frame.current]
    v_adc_rms = math.sqrt(sum(x * x for x in ac_v) / 128)
    if v_adc_rms <= 5:
        raise ValueError("voltage ADC signal too small")
    i_adc_rms = math.sqrt(sum(x * x for x in ac_i) / 128)
    vi_adc_mean = sum(a * b for a, b in zip(ac_v, ac_i)) / 128
    return {
        "mean_v": mean_v,
        "mean_i": mean_i,
        "v_adc_rms": v_adc_rms,
        "i_adc_rms": i_adc_rms,
        "vi_adc_mean": vi_adc_mean,
    }


def measure(frame, calibration):
    stats = raw_frame_stats(frame)
    remove_dc = calibration.get("remove_dc", True)
    base_v = stats["mean_v"] if remove_dc else 0.0
    base_i = stats["mean_i"] if remove_dc else 0.0
    v = [(x - base_v - calibration["voltage_offset"]) * calibration["voltage_scale"] for x in frame.voltage]
    i = [(x - base_i - calibration["current_offset"]) * calibration["current_scale"] * calibration["current_sign"] for x in frame.current]
    vrms = math.sqrt(sum(x*x for x in v) / 128)
    irms = math.sqrt(sum(x*x for x in i) / 128)
    power = sum(a*b for a, b in zip(v, i)) / 128
    clamp_w = calibration.get("negative_clamp_w", 5.0)
    if not all(math.isfinite(x) for x in (vrms, irms, power)) or power < -clamp_w or power > 1_000_000:
        raise ValueError("invalid or negative power; verify channels, gain, zero and polarity")
    if power < 0:
        power = 0.0
    return {"voltage_v": vrms, "current_a": irms, "power_w": power,
            "power_factor": min(1.0, power/(vrms*irms)) if vrms*irms > 1e-9 else None}
