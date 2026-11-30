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


FRAME_SPECS = {
    128: (b"\x68\x00\x02", 518, 512, 256),
    32: (b"\x68\x80\x00", 134, 128, 64),
}


class Decoder:
    """Preserve the order of frames and loss boundaries in fragmented TCP streams."""
    def __init__(self, points=128):
        if points not in FRAME_SPECS:
            raise ValueError("unsupported points_per_channel; expected 32 or 128")
        self.points = points
        self.header, self.frame_bytes, self.payload_bytes, self.word_count = FRAME_SPECS[points]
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
        payload_end = 3 + self.payload_bytes
        while len(self.buffer) - cursor >= 3:
            if self.buffer[cursor:cursor + 3] != self.header:
                cursor += 1
                skipped += 1
                continue
            if len(self.buffer) - cursor < self.frame_bytes:
                break
            packet = self.buffer[cursor:cursor + self.frame_bytes]
            words = struct.unpack(f"<{self.word_count}h", packet[3:payload_end])
            expected = (self.payload_bytes + sum(x & 65535 for x in words)) & 65535
            if packet[-1] != 0x11 or struct.unpack("<H", packet[payload_end:payload_end + 2])[0] != expected:
                cursor += 1
                skipped += 1
                failures += 1
                continue
            if skipped:
                result.append(Gap(skipped, failures))
                self.discarded += skipped
                self.bad += failures
                skipped = failures = 0
            result.append(Frame(words[:self.points], words[self.points:]))
            self.good += 1
            cursor += self.frame_bytes
        if skipped:
            result.append(Gap(skipped, failures))
            self.discarded += skipped
            self.bad += failures
        if cursor:
            del self.buffer[:cursor]
        return result


def encode_fixture(voltage, current):
    """Test fixture helper, never a device control command."""
    n = len(voltage)
    if n not in FRAME_SPECS or len(current) != n:
        raise ValueError("32 or 128 samples per channel required")
    header, _, payload_bytes, word_count = FRAME_SPECS[n]
    words = tuple(voltage) + tuple(current)
    return header + struct.pack(f"<{word_count}h", *words) + struct.pack("<H", (payload_bytes + sum(x & 65535 for x in words)) & 65535) + b"\x11"


def raw_frame_stats(frame):
    """Per-cycle AC statistics for 32-point (1600Hz) or 128-point (6400Hz) YS8000 frames."""
    n = len(frame.voltage)
    if n not in FRAME_SPECS or len(frame.current) != n:
        raise ValueError("unexpected frame channel length")
    if any(abs(x) >= 32760 for x in frame.voltage + frame.current):
        raise ValueError("ADC clipping")
    mean_v = sum(frame.voltage) / n
    mean_i = sum(frame.current) / n
    ac_v = [x - mean_v for x in frame.voltage]
    ac_i = [x - mean_i for x in frame.current]
    v_adc_rms = math.sqrt(sum(x * x for x in ac_v) / n)
    if v_adc_rms <= 5:
        raise ValueError("voltage ADC signal too small")
    i_adc_rms = math.sqrt(sum(x * x for x in ac_i) / n)
    vi_adc_mean = sum(a * b for a, b in zip(ac_v, ac_i)) / n
    return {
        "mean_v": mean_v,
        "mean_i": mean_i,
        "v_adc_rms": v_adc_rms,
        "i_adc_rms": i_adc_rms,
        "vi_adc_mean": vi_adc_mean,
    }


def measure(frame, calibration):
    stats = raw_frame_stats(frame)
    n = len(frame.voltage)
    remove_dc = calibration.get("remove_dc", True)
    base_v = stats["mean_v"] if remove_dc else 0.0
    base_i = stats["mean_i"] if remove_dc else 0.0
    v = [(x - base_v - calibration["voltage_offset"]) * calibration["voltage_scale"] for x in frame.voltage]
    i = [(x - base_i - calibration["current_offset"]) * calibration["current_scale"] * calibration["current_sign"] for x in frame.current]
    vrms = math.sqrt(sum(x*x for x in v) / n)
    irms = math.sqrt(sum(x*x for x in i) / n)
    power = sum(a*b for a, b in zip(v, i)) / n
    clamp_w = calibration.get("negative_clamp_w", 5.0)
    if not all(math.isfinite(x) for x in (vrms, irms, power)) or power < -clamp_w or power > 1_000_000:
        raise ValueError("invalid or negative power; verify channels, gain, zero and polarity")
    if power < 0:
        power = 0.0
    return {"voltage_v": vrms, "current_a": irms, "power_w": power,
            "power_factor": min(1.0, power/(vrms*irms)) if vrms*irms > 1e-9 else None}
