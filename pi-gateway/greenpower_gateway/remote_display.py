"""Recognize authenticated WayVNC clients routed through approved VPN links."""
import ipaddress
import json
from pathlib import Path
import pwd
import re
import stat
import subprocess

from .config import load
from .network import command, service_active, switch

STATE = Path("/run/greenpower-vpn-display/session")


def desktop_uid():
    try:
        return pwd.getpwnam("pi").pw_uid
    except KeyError:
        return None


def socket_candidates(explicit):
    if explicit:
        return [Path(explicit)]
    candidates = [Path("/run/wayvnc/wayvncctl"), Path("/run/wayvncctl"), Path("/tmp/wayvncctl")]
    uid = desktop_uid()
    if uid is not None:
        candidates.extend((Path(f"/run/user/{uid}/wayvncctl"), Path(f"/tmp/wayvncctl-{uid}")))
    return candidates


def client_list(override):
    for candidate in socket_candidates(override):
        try:
            info = candidate.lstat()
            if not stat.S_ISSOCK(info.st_mode) or (not override and info.st_uid not in (0, desktop_uid())):
                continue
            result = subprocess.run(
                ["/usr/bin/wayvncctl", "--socket", str(candidate), "--json", "client-list"],
                capture_output=True, text=True, timeout=2, check=True,
            )
            clients = json.loads(result.stdout)
            if isinstance(clients, dict):
                clients = clients.get("clients")
            if isinstance(clients, list):
                return clients
        except (OSError, ValueError, subprocess.SubprocessError):
            continue
    return None


def peer_ip(value):
    if not isinstance(value, str):
        return None
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        endpoint = re.fullmatch(r"(?:\[([^\]]+)\]|([0-9.]+)):[0-9]+", value)
        if not endpoint:
            return None
        try:
            address = ipaddress.ip_address(endpoint[1] or endpoint[2])
        except ValueError:
            return None
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    if address.is_loopback or address.is_multicast or address.is_link_local or address.is_unspecified:
        return None
    return address


def route_interface(address):
    family = "-4" if address.version == 4 else "-6"
    try:
        routes = json.loads(command("ip", "-j", family, "route", "get", str(address)).stdout)
    except (RuntimeError, ValueError):
        return None
    return routes[0].get("dev") if routes else None


def matched_vpn(clients, interfaces):
    for client in clients:
        if not isinstance(client, dict) or not client.get("username"):
            continue
        address = peer_ip(client.get("address"))
        if address is not None:
            interface = route_interface(address)
            if interface in interfaces:
                return interface
    return None


def evaluate(config_path, *, apply=False, state=STATE):
    network = load(config_path)["network"]
    settings = network["remote_display"]
    mode = network["mode"]
    if not settings["enabled"]:
        return {"status": "VPN 屏幕识别已关闭", "mode": mode}
    clients = client_list(settings["control_socket"])
    if clients is None:
        return {"status": "等待 WayVNC 控制服务", "mode": mode}
    interface = matched_vpn(clients, settings["interfaces"])
    if not interface:
        if apply:
            state.unlink(missing_ok=True)
        return {"status": "没有通过指定 VPN 登录的远程屏幕", "mode": mode}
    report = {"status": "检测到通过 VPN 登录的远程屏幕", "mode": mode, "vpn_interface": interface}
    if not apply or not service_active() or network["boot_policy"] != "display":
        return report
    if not (network["socket_profile"] and network["hotspot_profile"]):
        return {**report, "status": "VPN 屏幕已接入，等待配置两种电表网络"}
    state.parent.mkdir(mode=0o700, exist_ok=True)
    try:
        marker = state.open("x")  # One automatic switch per continuously active VPN screen.
    except FileExistsError:
        return report
    with marker:
        if mode == "pi-hotspot":
            return report
        try:
            switch(config_path, "pi-hotspot")
        except (RuntimeError, OSError, ValueError) as error:
            return {**report, "attempted_switch": True, "status": f"VPN 屏幕已接入，切换失败：{error}"}
        return {**report, "attempted_switch": True, "mode": "pi-hotspot", "status": "VPN 屏幕已触发方案 1，等待电表采集"}
