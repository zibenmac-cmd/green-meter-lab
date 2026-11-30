"""Configuration contains no passwords; credentials come from the environment."""
import copy
import ipaddress
import json
import math
import re
from uuid import UUID
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_DEVICE = {
    "id": "washer-01", "name": "1楼洗衣机01", "host": "192.168.1.2", "port": 8266,
    "source_ip": "", "hotspot_host": "", "hotspot_port": 8266, "sample_rate_configured": 6400, "points_per_channel": 128, "start_data_on_connect": False,
    "power_control_enabled": False, "relay_encoding": "manual_utf8", "appliance_id": None,
    "cloud_token_env": "",
    "calibration": {"confirmed": False, "sample_rate_verified": False, "freshness_verified": False,
                    "remove_dc": True, "negative_clamp_w": 5.0,
                    "voltage_scale": 1.935205, "current_scale": 0.011848,
                    "voltage_offset": 0.0, "current_offset": 0.0, "current_sign": 1},
    "washing": {"enabled": False, "confirmed": False, "on_w": 50, "off_w": 10,
                "start_seconds": 10, "finish_seconds": 300, "minimum_cycle_seconds": 60,
                "baseline_seconds": 30, "maximum_gap_seconds": 2.5},
}
NETWORK_MODES = ("socket-wifi", "pi-hotspot")
DEFAULT_NETWORK = {
    "mode": "manual", "boot_policy": "manual", "interface": "wlan1", "uplink": "wlan0",
    "ap_cidr": "10.42.67.1/24", "socket_profile": "", "hotspot_profile": "",
    "remote_display": {"enabled": True, "interfaces": ["tailscale0", "wg0"], "control_socket": ""},
}
DEFAULT = {
    "schema_version": 1, "network": DEFAULT_NETWORK, "gateway_id": "greenpower-pi-01", "mode": "real",
    "data_dir": "/var/lib/greenpower-gateway", "summary_seconds": 1.0,
    "stale_seconds": 15, "upload_interval_seconds": 10,
    "min_frame_fraction": 0.85, "max_burst_seconds": 2.5,
    "max_database_mb": 512, "history_days": 3,
    "raw": {"enabled": False, "max_total_mb": 128, "segment_mb": 8},
    "cloud": {"enabled": False, "base_url": "https://um-sdg-greenpower.pages.dev",
              "token_env": "GML_INGEST_KEY", "waveforms": False,
              "active_upload_seconds": 10, "idle_upload_seconds": 30, "power_step_w": 15.0},
    "n8n": {"enabled": False, "webhook_url": "", "token_env": "GML_N8N_TOKEN",
            "max_event_age_seconds": 120},
    "devices": [DEFAULT_DEVICE],
}


def merge(base, override):
    out = copy.deepcopy(base)
    for key, value in override.items():
        if key not in out:
            raise ValueError("unknown configuration key: " + key)
        out[key] = merge(out[key], value) if isinstance(value, dict) and isinstance(out[key], dict) else value
    return out


def number(value, lo, hi, label):
    if isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) or not lo <= value <= hi:
        raise ValueError("invalid " + label)


def loopback(host):
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


def url_check(url):
    u = urlsplit(url)
    if not u.hostname or u.username or u.password or u.fragment or u.query:
        raise ValueError("endpoint requires a host, no embedded credentials/query/fragment")
    if u.scheme != "https" and not (u.scheme == "http" and loopback(u.hostname)):
        raise ValueError("HTTPS required except for loopback testing")
    return u


def load(path):
    supplied = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(supplied, dict):
        raise ValueError("configuration must be a JSON object")
    config = merge(DEFAULT, supplied)
    config["devices"] = [merge(DEFAULT_DEVICE, d) for d in supplied.get("devices", [{}])]
    validate(config)
    return config


def validate(c):
    if type(c["schema_version"]) is not int or c["schema_version"] != 1 or c["mode"] not in ("real", "simulation"):
        raise ValueError("unsupported config schema / mode")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", c["gateway_id"]):
        raise ValueError("invalid gateway_id")
    if not Path(c["data_dir"]).is_absolute():
        raise ValueError("data_dir must be an absolute path")
    for key, lo, hi in [("summary_seconds", 0.5, 10), ("stale_seconds", 3, 300),
                        ("upload_interval_seconds", 1, 300), ("max_database_mb", 16, 100_000),
                        ("history_days", 1, 3650), ("min_frame_fraction", 0.1, 1),
                        ("max_burst_seconds", 1, 30)]:
        number(c[key], lo, hi, key)
    if not isinstance(c["devices"], list) or not 1 <= len(c["devices"]) <= 32:
        raise ValueError("configure 1–32 devices; capacity still requires hardware validation")
    for obj, keys in [(c["raw"], ("enabled",)), (c["cloud"], ("enabled",)), (c["n8n"], ("enabled",))]:
        if any(type(obj[k]) is not bool for k in keys):
            raise ValueError("enable flags must be JSON booleans")
    for key in ("segment_mb", "max_total_mb"):
        number(c["raw"][key], 1, 100_000, "raw "+key)
    if c["raw"]["segment_mb"] < 1 or c["raw"]["max_total_mb"] < 2*c["raw"]["segment_mb"]:
        raise ValueError("raw storage quota must fit two segments")
    network = c.get("network", DEFAULT_NETWORK)
    validate_network(network)
    ids, endpoints, hotspot_endpoints = set(), set(), set()
    for d in c["devices"]:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", d["id"]) or d["id"] in ids:
            raise ValueError("device IDs must be valid and unique")
        ids.add(d["id"])
        ipaddress.IPv4Address(d["host"])
        if d["source_ip"]:
            ipaddress.IPv4Address(d["source_ip"])
        if d.get("hotspot_host"):
            peer = ipaddress.IPv4Address(d["hotspot_host"])
            ap = ipaddress.IPv4Interface(network["ap_cidr"])
            if peer not in ap.network or peer in (ap.ip, ap.network.network_address, ap.network.broadcast_address):
                raise ValueError("树莓派热点模式下，插座 IP 必须是热点子网内的独立设备地址")
            number(d["hotspot_port"], 1, 65535, "hotspot TCP port")
            if type(d["hotspot_port"]) is not int:
                raise ValueError("hotspot TCP port must be an integer")
            target = (peer, d["hotspot_port"])
            if target in hotspot_endpoints:
                raise ValueError("树莓派热点下不能重复使用同一插座 IP 和端口")
            hotspot_endpoints.add(target)
        endpoint = (d["host"], d["port"])
        if endpoint in endpoints:
            raise ValueError("duplicate endpoint: cannot count one socket as two machines")
        endpoints.add(endpoint)
        number(d["port"], 1, 65535, "port")
        number(d["sample_rate_configured"], 400, 20000, "sample rate")
        if type(d["port"]) is not int or type(d["sample_rate_configured"]) is not int:
            raise ValueError("port and configured sample rate must be integers")
        if type(d["points_per_channel"]) is not int or d["points_per_channel"] not in (32, 128):
            raise ValueError("points_per_channel must be 32 (YS8000 1600/3200Hz) or 128 (YS8000 6400Hz)")
        if not isinstance(d["name"], str) or not d["name"].strip() or len(d["name"]) > 80:
            raise ValueError("invalid device display name")
        if d["relay_encoding"] not in ("manual_utf8", "single_byte"):
            raise ValueError("unsupported relay encoding")
        if d["cloud_token_env"] and not re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", d["cloud_token_env"]):
            raise ValueError("invalid per-device credential variable")
        cal = d["calibration"]
        if any(type(d[k]) is not bool for k in ("start_data_on_connect", "power_control_enabled")):
            raise ValueError("device flags must be JSON booleans")
        if any(type(cal[k]) is not bool for k in ("confirmed", "sample_rate_verified", "freshness_verified", "remove_dc")):
            raise ValueError("verification and AC-coupling flags must be JSON booleans")
        number(cal["negative_clamp_w"], 0, 100, "negative_clamp_w")
        for k in ("voltage_scale", "current_scale"):
            number(cal[k], 1e-9, 1000, k)
        for k in ("voltage_offset", "current_offset"):
            number(cal[k], -32768, 32767, k)
        if type(cal["current_sign"]) is bool or cal["current_sign"] not in (-1, 1):
            raise ValueError("current_sign must be -1 or 1")
        w = d["washing"]
        if any(type(w[k]) is not bool for k in ("enabled", "confirmed")):
            raise ValueError("washing flags must be JSON booleans")
        for k, lo, hi in [("on_w", 0.01, 1_000_000), ("off_w", 0, 1_000_000),
                          ("start_seconds", 1, 300), ("finish_seconds", 30, 7200),
                          ("minimum_cycle_seconds", 1, 86400), ("baseline_seconds", 1, 7200),
                          ("maximum_gap_seconds", 1, 30)]:
            number(w[k], lo, hi, k)
        if w["off_w"] >= w["on_w"]:
            raise ValueError("on_w must exceed off_w (hysteresis)")
        if c["mode"] == "real" and (loopback(d["host"]) or d["id"].startswith("demo-")):
            raise ValueError("loopback/demo devices require simulation mode")
        if c["mode"] == "simulation" and (not loopback(d["host"]) or not d["id"].startswith("demo-")):
            raise ValueError("simulation sensors must be loopback and have demo- IDs")
    if c["mode"] == "simulation" and network["mode"] != "manual":
        raise ValueError("simulation must not manage Wi-Fi")
    if type(c["cloud"]["waveforms"]) is not bool:
        raise ValueError("cloud.waveforms must be a JSON boolean")
    number(c["cloud"]["active_upload_seconds"], 1, 45, "cloud active_upload_seconds")
    number(c["cloud"]["idle_upload_seconds"], 1, 45, "cloud idle_upload_seconds")
    number(c["cloud"]["power_step_w"], 0, 10000, "cloud power_step_w")
    if c["cloud"]["idle_upload_seconds"] < c["cloud"]["active_upload_seconds"]:
        raise ValueError("cloud idle_upload_seconds must be >= active_upload_seconds")
    for sink, key in [("cloud", "base_url"), ("n8n", "webhook_url")]:
        s = c[sink]
        if not re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", s["token_env"]):
            raise ValueError("invalid credential environment variable name")
        if s["enabled"]:
            u = url_check(s[key])
            if c["mode"] == "simulation" and not loopback(u.hostname):
                raise ValueError("simulation may upload only to loopback receivers")
    if not 10 <= c["n8n"]["max_event_age_seconds"] <= 86400:
        raise ValueError("invalid n8n event age")


def validate_network(network):
    if network["boot_policy"] not in ("manual", "display"):
        raise ValueError("开机选网策略应为 manual 或 display")
    if network["mode"] not in ("manual", *NETWORK_MODES):
        raise ValueError("未知的网关连接模式")
    for name in ("interface", "uplink"):
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,14}", network[name]):
            raise ValueError("无线网卡接口名称无效")
    remote = network["remote_display"]
    interfaces = remote["interfaces"]
    if type(remote["enabled"]) is not bool:
        raise ValueError("VPN 远程屏幕启用选项应为 true / false")
    if (not isinstance(interfaces, list) or not 1 <= len(interfaces) <= 8
        or any(not isinstance(item, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,14}", item)
               or item in (network["interface"], network["uplink"], "lo") for item in interfaces)):
        raise ValueError("VPN 网卡名称有效且需独立于插座侧及上行接口")
    control_socket = remote["control_socket"]
    if not isinstance(control_socket, str) or (control_socket and not Path(control_socket).is_absolute()):
        raise ValueError("WayVNC 控制通道需使用绝对路径")
    if network["interface"] == network["uplink"]:
        raise ValueError("设备侧和上行必须使用不同的网卡")
    ap = ipaddress.IPv4Interface(network["ap_cidr"])
    if not ap.ip.is_private or ap.ip.is_loopback or ap.ip.is_link_local or ap.network.prefixlen != 24 or ap.ip in (
        ap.network.network_address, ap.network.broadcast_address
    ):
        raise ValueError("树莓派热点需使用独立的私有 /24 IPv4 网段")
    if network["mode"] != "manual" and not (network["socket_profile"] and network["hotspot_profile"]):
        raise ValueError("请先配置两种设备侧 Wi-Fi 连接")
    for key in ("socket_profile", "hotspot_profile"):
        if network[key]:
            UUID(network[key])
    if network["socket_profile"] and network["socket_profile"] == network["hotspot_profile"]:
        raise ValueError("两种模式需要各自的 NetworkManager 配置")


def device_target(device, network):
    if network["mode"] == "pi-hotspot":
        return {**device, "host": device["hotspot_host"], "port": device["hotspot_port"],
                "source_ip": str(ipaddress.IPv4Interface(network["ap_cidr"]).ip)}
    if network["mode"] == "socket-wifi":
        return {**device, "source_ip": ""}
    return device


def profile(d):
    return "adc-shape-v1|socket128|client|{}|{}|{}|{}".format(d["host"], d["port"], d["sample_rate_configured"], d.get("points_per_channel", 128))
