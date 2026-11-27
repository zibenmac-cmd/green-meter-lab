"""Switch two dedicated device-side NetworkManager profiles."""
from contextlib import contextmanager
import fcntl
import ipaddress
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile
import time
from uuid import uuid4

from .config import NETWORK_MODES, device_target, load, validate

PROFILE_NAMES = {"socket-wifi": "greenpower-socket", "pi-hotspot": "greenpower-hotspot"}
SYSTEMD_UNIT = "greenpower-gateway.service"
KEYFILE_DIRECTORY = Path("/etc/NetworkManager/system-connections")


def command(*args, check=True):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=75)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError(f"{args[0]} 无法运行或等待超时") from error
    if check and result.returncode:
        # Command output may contain network details supplied by NetworkManager.
        raise RuntimeError(f"{args[0]} 操作失败（退出码 {result.returncode}）")
    return result


def ip_json(*args):
    return json.loads(command("ip", "-j", "-4", *args).stdout)


def write_config(path, config):
    """Replace a validated config without truncating it on partial writes."""
    validate(config)
    original = path.stat()
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".gateway-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as target:
            os.fchown(target.fileno(), original.st_uid, original.st_gid)
            os.fchmod(target.fileno(), original.st_mode & 0o777)
            json.dump(config, target, ensure_ascii=False, indent=2)
            target.write("\n")
            target.flush()
            os.fsync(target.fileno())
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


@contextmanager
def config_lock(path):
    with path.with_name("network.lock").open("a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def profile_id(network, mode):
    return network["hotspot_profile" if mode == "pi-hotspot" else "socket_profile"]


def active_profile(interface):
    output = command("nmcli", "-t", "-f", "UUID,DEVICE", "connection", "show", "--active").stdout
    return next((line.split(":", 1)[0] for line in output.splitlines()
                 if line.partition(":")[2] == interface), "")


def inspect_interfaces(network, require_ap=False):
    output = command("nmcli", "-t", "-f", "DEVICE,TYPE", "device", "status").stdout
    if network["interface"]+":wifi" not in output.splitlines():
        raise ValueError(f'找不到设备侧 Wi-Fi 网卡 {network["interface"]}')
    if not any(line.startswith(network["uplink"]+":") for line in output.splitlines()):
        raise ValueError(f'找不到上行网卡 {network["uplink"]}')
    if require_ap:
        capability = command("nmcli", "-g", "WIFI-PROPERTIES.AP", "device", "show", network["interface"]).stdout.strip()
        if capability != "yes":
            raise ValueError("设备侧无线网卡未报告支持 AP 模式")
    if any(route.get("dev") == network["interface"] for route in ip_json("route", "show", "default")):
        raise ValueError("设备侧网卡正在承担默认路由。请先让独立上行网卡承担上网连接")
    ssh_client = os.environ.get("SSH_CONNECTION", "").split()
    if len(ssh_client) == 4 and ssh_client[2] in interface_addresses(network["interface"]):
        raise ValueError("当前 SSH 会话经过设备侧网卡，请通过上行网卡或本机终端运行")


def routed_source(host, interface):
    routes = ip_json("route", "get", host)
    if not routes or routes[0].get("dev") != interface or routes[0].get("gateway"):
        raise RuntimeError(f"插座 {host} 当前无法通过设备侧网卡 {interface} 直连")
    source = routes[0].get("prefsrc") or routes[0].get("src")
    if not source:
        raise RuntimeError(f"设备侧网卡 {interface} 尚未取得 IPv4 地址")
    return source


def interface_addresses(interface):
    return [address["local"] for details in ip_json("address", "show", "dev", interface)
            for address in details.get("addr_info", []) if "local" in address]


def verify_routes(config):
    network = config["network"]
    if network["mode"] == "pi-hotspot":
        ap_ip = str(ipaddress.IPv4Interface(network["ap_cidr"]).ip)
        if ap_ip not in interface_addresses(network["interface"]):
            raise RuntimeError("树莓派热点未取得配置的 IPv4 地址")
    for original in config["devices"]:
        target = device_target(original, network)
        if not target["host"]:
            continue
        source = routed_source(target["host"], network["interface"])
        if target["source_ip"] and source != target["source_ip"]:
            raise RuntimeError("热点的实际 IPv4 地址与配置不一致")
    routes = ip_json("route", "show", "default")
    if any(route.get("dev") == network["interface"] for route in routes):
        raise RuntimeError("设备侧网卡成为默认路由，已取消切换")
    return any(route.get("dev") == network["uplink"] for route in routes)


def activate(identifier, interface):
    command("nmcli", "--wait", "15", "connection", "up", "uuid", identifier, "ifname", interface)


def set_autoconnect(identifier, state):
    if identifier:
        command("nmcli", "connection", "modify", "uuid", identifier,
                "connection.autoconnect", "yes" if state else "no")


def service_active():
    return command("systemctl", "is-active", "--quiet", SYSTEMD_UNIT, check=False).returncode == 0


def plan_switch(config, mode):
    if mode not in NETWORK_MODES:
        raise ValueError("请选择 socket-wifi 或 pi-hotspot")
    network = config["network"]
    network["mode"] = mode
    validate(config)
    inspect_interfaces(network, require_ap=mode == "pi-hotspot")
    interface = network["interface"]
    if mode == "pi-hotspot":
        ap_subnet = ipaddress.IPv4Interface(network["ap_cidr"]).network
        connected_routes = ip_json("route", "show", "scope", "link")
        if any(r.get("dev") != interface and r.get("dst", "default") != "default"
               and ap_subnet.overlaps(ipaddress.IPv4Network(r["dst"], strict=False))
               for r in connected_routes):
            raise ValueError("树莓派热点网段和现有网络重叠")


def switch(path, mode):
    with config_lock(path):
        config = load(path)
        network = config["network"]
        interface = network["interface"]
        previous_mode = network["mode"]
        plan_switch(config, mode)
        target = profile_id(network, mode)
        other = profile_id(network, alternate_mode(mode))
        previous = active_profile(interface)
        old_uplink = any(r.get("dev") == network["uplink"] for r in ip_json("route", "show", "default"))
        if previous == target and previous_mode == mode:
            return verify_routes(config)
        running = service_active()
        if running:
            command("systemctl", "stop", SYSTEMD_UNIT)
        saved = False
        try:
            activate(target, interface)
            online = verify_routes(config)
            if old_uplink and not online:
                raise RuntimeError("切换后上行默认路由消失")
            set_autoconnect(other, False)
            set_autoconnect(target, True)
            write_config(path, config)
            saved = True
            if running:
                command("systemctl", "start", SYSTEMD_UNIT)
        except (RuntimeError, OSError, ValueError) as error:
            restoration = []
            if previous != target:
                try:
                    command("nmcli", "connection", "down", "uuid", target, check=False)
                    if previous:
                        activate(previous, interface)
                except RuntimeError:
                    restoration.append("原设备侧连接")
            try:
                set_autoconnect(target, previous_mode == mode)
                set_autoconnect(other, previous_mode not in ("manual", mode))
            except RuntimeError:
                restoration.append("自动连接设置")
            if saved:
                network["mode"] = previous_mode
                try:
                    write_config(path, config)
                except (OSError, ValueError):
                    restoration.append("网关配置")
            if running:
                try:
                    command("systemctl", "start", SYSTEMD_UNIT)
                except RuntimeError:
                    restoration.append("采集服务")
            if restoration:
                raise RuntimeError(f"{error}。以下项目未能自动恢复："+"、".join(restoration)) from error
            raise RuntimeError(f"{error}。已恢复切换前的配置") from error
        return online


def alternate_mode(mode):
    return next(candidate for candidate in NETWORK_MODES if candidate != mode)


def display_connected(root=Path("/sys/class/drm")):
    for status in root.glob("card*-HDMI-A-*/status"):
        try:
            if status.read_text().strip() == "connected":
                return True
        except OSError:
            continue
    return False


def select_at_boot(path, read_display=display_connected, wait=time.sleep):
    """Inspect HDMI at service start, then select the configured topology once."""
    with config_lock(path):
        config = load(path)
        network = config["network"]
        if network["boot_policy"] == "manual":
            return network["mode"], "manual"
        has_display = False
        for attempt in range(5):
            if read_display():
                has_display = True
                break
            if attempt < 4:
                wait(0.75)
        mode = "pi-hotspot" if has_display else "socket-wifi"
        # Save the selection for late USB insertion and autoconnect. Never operate
        # the meter itself from a boot probe.
        network["mode"] = mode
        write_config(path, config)
        target = profile_id(network, mode)
        other = profile_id(network, alternate_mode(mode))
        set_autoconnect(other, False)
        try:
            plan_switch(config, mode)
        except ValueError as error:
            if not str(error).startswith("找不到设备侧"):
                set_autoconnect(target, False)
                raise
            set_autoconnect(target, True)
            return mode, "waiting-for-wifi-adapter"
        set_autoconnect(target, True)
        interface = network["interface"]
        try:
            if active_profile(interface) != target:
                activate(target, interface)
        except RuntimeError:
            return mode, "waiting-for-device-network"
        online = verify_routes(config)
        return mode, "uplink-route-ready" if online else "waiting-for-uplink"


def saved_hotspot(network):
    profile = profile_id(network, "pi-hotspot")
    if not profile:
        raise ValueError("请先用菜单 3 保存树莓派热点")
    def value(field):
        return command("nmcli", "--show-secrets", "-e", "no", "-g", field,
                       "connection", "show", "uuid", profile).stdout.removesuffix("\n")
    return value("802-11-wireless.ssid"), value("802-11-wireless-security.psk")


def keyfile(identifier, mode, network, ssid, password):
    raw = ssid.encode()
    if not 1 <= len(raw) <= 32 or not ssid.isprintable():
        raise ValueError("SSID 需为 1–32 字节的可显示字符")
    if password or mode == "pi-hotspot":
        binary_psk = mode == "socket-wifi" and re.fullmatch(r"[0-9a-fA-F]{64}", password)
        if not binary_psk and (not 8 <= len(password) <= 63 or not password.isascii() or not password.isprintable()):
            raise ValueError("WPA2 密码需为 8–63 个可打印 ASCII 字符")
    def keyfile_text(value):
        return value.replace("\\", "\\\\").replace(" ", "\\s")

    is_ap = mode == "pi-hotspot"
    # A byte list represents all SSIDs unambiguously, including numeric SSIDs.
    encoded_ssid = ";".join(map(str, raw))+";"
    lines = ["[connection]", f"id={PROFILE_NAMES[mode]}", f"uuid={identifier}", "type=wifi",
             f'interface-name={network["interface"]}', "autoconnect=false", "autoconnect-priority=100",
             "", "[wifi]", f"ssid={encoded_ssid}", "mode=ap" if is_ap else "mode=infrastructure"]
    if is_ap:
        lines += ["band=bg"]
    if password:
        lines += ["", "[wifi-security]", "key-mgmt=wpa-psk", "proto=rsn;", f"psk={keyfile_text(password)}"]
    lines += ["", "[ipv4]", "never-default=true", "ignore-auto-dns=true",
              "method=shared" if is_ap else "method=auto"]
    if is_ap:
        lines += [f'address1={network["ap_cidr"]}']
    return "\n".join(lines + ["", "[ipv6]", "method=disabled", ""])


def save_profiles(path, config, socket_wifi, hotspot_wifi, *, offline=False):
    network = config["network"]
    if network["socket_profile"] or network["hotspot_profile"]:
        raise ValueError("已保存两种连接配置，选择切换模式即可使用")
    staged = []
    if len(NETWORK_MODES) != 2 or len((socket_wifi, hotspot_wifi)) != 2:
        raise ValueError("expected two Wi-Fi profile tuples")
    for mode, (ssid, password) in zip(NETWORK_MODES, (socket_wifi, hotspot_wifi)):
        identifier = str(uuid4())
        field = "hotspot_profile" if mode == "pi-hotspot" else "socket_profile"
        network[field] = identifier
        contents = keyfile(identifier, mode, network, ssid, password)
        staged.append((KEYFILE_DIRECTORY/f"{PROFILE_NAMES[mode]}-{identifier}.nmconnection", contents))
    validate(config)
    if not offline:
        inspect_interfaces(network, require_ap=False)
    created = []
    try:
        for profile_path, contents in staged:
            fd = os.open(profile_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            created.append(profile_path)
            with os.fdopen(fd, "w", encoding="utf-8") as target:
                target.write(contents)
            if not offline:
                command("nmcli", "connection", "load", str(profile_path))
        write_config(path, config)
    except (RuntimeError, OSError, ValueError):
        for profile_path in created:
            profile_path.unlink(missing_ok=True)
        if not offline:
            command("nmcli", "connection", "reload", check=False)
        raise
