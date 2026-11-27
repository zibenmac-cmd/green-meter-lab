"""Interactive, local-only switch and device command panel."""
import copy
import getpass
import json
from pathlib import Path
import socket
import time

from .config import device_target, load
from .network import (SYSTEMD_UNIT, active_profile, command, config_lock, profile_id, save_profiles,
                      ip_json, plan_switch, saved_hotspot, service_active, switch, verify_routes, write_config)
from .protocol import NETWORK_SETTINGS, network_setting
from .remote_display import evaluate
from .storage import Store

MODE_NAMES = {"manual": "手动网络", "socket-wifi": "方案 2 · 连接插座热点", "pi-hotspot": "方案 1 · 树莓派开热点"}
PANEL_MODES = {"1": "pi-hotspot", "2": "socket-wifi"}
ACTIONS = {"5": ("start-data", "开始采集"), "6": ("stop-data", "停止采集"),
           "7": ("power-on", "开启供电"), "8": ("power-off", "关闭供电"),
           "9": ("query-config", "查询插座网络配置"), "m": ("query-mode", "查询 Wi-Fi 模式"),
           "t": ("query-role", "查询 TCP 角色")}


def send_control(config, request):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(7)
        client.connect(str(Path(config["data_dir"])/"control.sock"))
        client.sendall((json.dumps(request)+"\n").encode())
        with client.makefile("rb") as response:
            return json.loads(response.readline(8192))


def ask(label, default=""):
    value = input(f"{label} [{default}] " if default else f"{label} ").strip()
    return value or default


def setup(path):
    with config_lock(path):
        config = load(path)
        network = config["network"]
        if network["socket_profile"] or network["hotspot_profile"]:
            print("两种模式已保存。可直接选择 1 或 2 切换。")
            return
        network["interface"] = ask("插座侧 USB Wi-Fi 接口", network["interface"])
        network["uplink"] = ask("校园网侧接口", network["uplink"])
        network["ap_cidr"] = ask("树莓派热点 IPv4 网段", network["ap_cidr"])
        network["boot_policy"] = "display"
        socket_ssid = ask("插座原热点名称", "Wifi_Socket_1")
        socket_password = getpass.getpass("插座原热点密码（开放热点留空） ")
        hotspot_ssid = ask("树莓派热点名称", "GreenPower-Pi")
        hotspot_password = getpass.getpass("为树莓派热点设置 WPA2 密码 ")
        print("填入插座加入树莓派热点后的固定或已分配 IP。可稍后用菜单 4 补填。")
        for device in config["devices"]:
            device["hotspot_host"] = ask(f'{device["id"]} 在树莓派热点下的 IP', device["hotspot_host"])
        save_profiles(path, config, (socket_ssid, socket_password), (hotspot_ssid, hotspot_password))
        print("已保存。选择 1 或 2 应用连接模式。")


def select_device(config):
    devices = config["devices"]
    if len(devices) == 1:
        return devices[0]
    for device in devices:
        print(f'{device["id"]}  {device["name"]}')
    identifier = ask("设备编号")
    if not identifier:
        return None
    for device in devices:
        if device["id"] == identifier:
            return device
    raise ValueError("找不到这个设备编号")


def edit_device(path, settings):
    with config_lock(path):
        config = load(path)
        device = select_device(config)
        if device is None:
            return
        original = copy.deepcopy(config)
        if settings == "hotspot":
            device["hotspot_host"] = ask("插座在树莓派热点下的实际 IP", device["hotspot_host"])
            device["hotspot_port"] = int(ask("该模式下的 TCP 端口", str(device["hotspot_port"])))
        else:
            enabled = ask("是否启用手动供电按钮（y/n）", "y" if device["power_control_enabled"] else "n")
            if enabled.lower() not in ("y", "n"):
                raise ValueError("请输入 y 或 n")
            device["power_control_enabled"] = enabled.lower() == "y"
            device["relay_encoding"] = ask("继电器指令编码 manual_utf8 或 single_byte", device["relay_encoding"])
        write_config(path, config)
        if service_active():
            try:
                command("systemctl", "restart", SYSTEMD_UNIT)
            except RuntimeError:
                write_config(path, original)
                command("systemctl", "start", SYSTEMD_UNIT)
                raise RuntimeError("重启失败，已恢复原配置") from None
        print("配置已应用。")


def show_status(config):
    network = config["network"]
    print(f'模式 {MODE_NAMES[network["mode"]]} · 设备侧 {network["interface"]} · 上行 {network["uplink"]}')
    if network["mode"] != "manual":
        current = active_profile(network["interface"])
        if current == profile_id(network, network["mode"]):
            online = verify_routes(config)
            print("设备侧连接已启用；"+("上行默认路由可用。" if online else "未检测到上行默认路由。"))
        else:
            print("设备侧 Wi-Fi 配置未激活。")
    for device in config["devices"]:
        target = device_target(device, network)
        endpoint = f'{target["host"]}:{target["port"]}' if target["host"] else "等待设置热点下的 IP"
        print(f'{target["id"]}  {endpoint}')
    if network["mode"] == "pi-hotspot":
        peers = ip_json("neigh", "show", "dev", network["interface"])
        peers = [peer["dst"] for peer in peers if peer.get("dst") and peer.get("lladdr")]
        if peers:
            print("热点已见邻居 IP（请核对哪个属于插座）：", "、".join(peers))
    directory = Path(config["data_dir"])
    if not (directory/"gateway.sqlite").is_file():
        return
    store = Store(directory, config["max_database_mb"])
    try:
        print(json.dumps(store.overview(), ensure_ascii=False, indent=2))
    finally:
        store.close()


def configure_socket(config):
    device = select_device(config)
    if device is None:
        return
    identifier = device["id"]
    print("YS8000 · 一次发送一条。mode:1 加入树莓派热点，mode:0 恢复插座热点，char:1 保持 TCP 服务器。")
    print("按 6 停止采集后设置。conn 和 pwd 在 mode:1 时使用；依手册需重启后核对。")
    field = ask("选择要发送的字段 mode / char / conn / pwd / ip / gate / mask / port").lower()
    if not field:
        return
    if field not in NETWORK_SETTINGS:
        raise ValueError("请从列出的设置中选择")
    value = getpass.getpass("输入 Wi-Fi 密码（隐藏） ") if field == "pwd" else ask("输入参数")
    network_setting(field, value)
    print(f"即将给 {identifier} 发送 {field} 设置。改网络可能需要重新连接插座。")
    if ask(f"确认发送，请输入设备编号 {identifier}") != identifier:
        print("未发送。")
        return
    result = send_control(config, {"device_id": identifier, "confirm_device": identifier,
                                   "action": "set-network", "field": field, "value": value})
    print(json.dumps(result, ensure_ascii=False, indent=2))


def send_checked(config, device, action, **extra):
    result = send_control(config, {"device_id": device["id"], "action": action, **extra})
    if not result.get("ok"):
        raise RuntimeError(result.get("error") or "本地网关未接受这条指令")
    return result


def prepare_meter(config, device, target_mode):
    settings = [("char", "1"), ("mode", "1" if target_mode == "pi-hotspot" else "0")]
    if target_mode == "pi-hotspot":
        ssid, password = saved_hotspot(config["network"])
        settings += [("conn", ssid), ("pwd", password)]
    # Validate all fields before putting any write on the existing TCP session.
    for field, value in settings:
        network_setting(field, value)
    send_checked(config, device, "stop-data")
    for field, value in settings:
        try:
            reply = send_checked(config, device, "set-network", confirm_device=device["id"], field=field, value=value)
        except (RuntimeError, OSError, ValueError):
            raise RuntimeError(f"{field} 未完成确认，已停止后续操作。请核对电表当前设置") from None
        # Firmware may close the old session as soon as the setting takes effect.
        if reply.get("peer_closed") and field != settings[-1][0]:
            raise RuntimeError(f"{field} 发送后电表断开，剩余设置需从可达的电表侧完成")
        print(f"{field} 已发送")


def wait_for_data(config, device, seconds=13):
    if not device_target(device, config["network"])["host"]:
        return "待填电表热点 IP"
    start = time.time()
    limit = time.monotonic()+seconds
    requested = False
    connected = False
    while time.monotonic() < limit:
        try:
            result = send_checked(config, device, "link-status")
        except (RuntimeError, OSError, ValueError):
            time.sleep(0.6)
            continue
        if result.get("last_reading_ms") and result["last_reading_ms"] >= int(start*1000):
            return "已收到新读数"
        if result.get("tcp_connected"):
            connected = True
            if not requested:
                requested = True
                try:
                    send_checked(config, device, "start-data")
                except (RuntimeError, OSError, ValueError):
                    pass
        time.sleep(0.6)
    return "TCP 已连接，等待有效采集数据" if connected else "等待电表接入并开启 TCP 服务"


def guided_switch(path, config, mode):
    plan_switch(copy.deepcopy(config), mode)
    device = select_device(config)
    if device is None:
        return
    if config["network"]["mode"] != mode and device_target(device, config["network"])["host"]:
        print("电表仍在当前网络时，可先逐条配置电表。电表已切换或离线时，直接切换树莓派网络。")
        if ask("b 同时配置电表 / 回车 只切换树莓派", "pi").lower() == "b":
            confirmation = ask(f'确认修改 {device["id"]} 的联网设置，请输入设备编号')
            if confirmation != device["id"]:
                print("已取消。")
                return
            prepare_meter(config, device, mode)
            input("按手册长按复位键重启电表，然后回车。")
    online = switch(path, mode)
    if not service_active():
        command("systemctl", "start", SYSTEMD_UNIT)
    print(MODE_NAMES[mode] + ("，上行默认路由可用。" if online else "，等待上行网络。"))
    print(wait_for_data(load(path), device))


def panel(path):
    while True:
        config = load(path)
        state = MODE_NAMES[config["network"]["mode"]]
        print(f"""
绿电实验室 · 树莓派网关    {state}
  1  树莓派开热点         2  连接插座热点
  3  配置两种 Wi-Fi       4  修改热点下的插座地址
  5  开始采集             6  停止采集
  7  开启供电             8  关闭供电
  9  查询网络配置         R  设置供电指令
  M  查询 Wi-Fi 模式      T  查询 TCP 角色
  C  设置 YS8000 联网      A  开机按 HDMI 自动选择
  S  查看采集状态         V  查看 VPN 屏幕状态
  G  启动采集服务
  Q  退出
""")
        try:
            choice = ask("请选择").lower()
            if choice == "q":
                return
            if choice in PANEL_MODES:
                guided_switch(path, config, PANEL_MODES[choice])
            elif choice == "3":
                setup(path)
            elif choice in ("4", "r"):
                edit_device(path, "hotspot" if choice == "4" else "relay")
            elif choice == "c":
                configure_socket(config)
            elif choice == "a":
                with config_lock(path):
                    fresh = load(path)
                    if not all(fresh["network"][key] for key in ("hotspot_profile", "socket_profile")):
                        raise ValueError("请先用菜单 3 配置两种连接")
                    fresh["network"]["boot_policy"] = "display"
                    write_config(path, fresh)
                print("下次开机将根据 HDMI 选择。接显示器用方案 1，没接用方案 2。")
            elif choice == "v":
                print(json.dumps(evaluate(path), ensure_ascii=False, indent=2))
            elif choice == "s":
                show_status(config)
            elif choice == "g":
                command("systemctl", "enable", "--now", SYSTEMD_UNIT)
                print("已启动采集服务。")
            elif choice in ACTIONS:
                action, label = ACTIONS[choice]
                device = select_device(config)
                if device is None:
                    continue
                if not device_target(device, config["network"])["host"]:
                    raise ValueError("请用菜单 4 设置该插座的热点 IP")
                identifier = device["id"]
                confirmation = ask(f"确认{label}，请输入设备编号 {identifier}") if choice in ("7", "8") else ""
                if choice in ("7", "8") and confirmation != identifier:
                    print("未发送。")
                    continue
                result = send_control(config, {"device_id": identifier, "action": action,
                                               "confirm_device": confirmation})
                print(json.dumps(result, ensure_ascii=False, indent=2))
            else:
                print("请选择菜单中的编号。")
        except (ValueError, OSError, RuntimeError) as error:
            print(f"操作未完成：{error}")
        except (EOFError, KeyboardInterrupt):
            return
