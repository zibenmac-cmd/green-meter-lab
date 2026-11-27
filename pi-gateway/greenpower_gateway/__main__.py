import argparse
import json
import logging
import os
import platform
import sys
from pathlib import Path
from . import __version__
from .calibrate import run_calibration
from .config import NETWORK_MODES, device_target, load
from .network import select_at_boot, switch
from .panel import panel, send_control
from .protocol import Decoder
from .remote_display import evaluate
from .service import Gateway
from .storage import Store


def main():
    p = argparse.ArgumentParser(description="GreenPower Raspberry Pi gateway")
    p.add_argument("--config", default="/etc/greenpower-gateway/gateway.json")
    p.add_argument("--version", action="version", version=__version__)
    sub = p.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run", help="run acquisition and upload services")
    run.add_argument("--seconds", type=float, default=0)
    sub.add_parser("check-config")
    sub.add_parser("doctor", help="configuration and environment report; no network writes")
    sub.add_parser("status")
    vpn = sub.add_parser("vpn-display", help="核对 WayVNC 远程屏幕的 VPN 连接")
    vpn.add_argument("--apply", action="store_true", help="新 VPN 屏幕会话可切换到方案 1")
    sub.add_parser("panel", help="树莓派网关操作菜单")
    sub.add_parser("select-at-boot", help="按配置在开机时选择设备 Wi-Fi")
    network = sub.add_parser("network", help="一条命令切换至已配置的连接模式")
    network.add_argument("mode", choices=NETWORK_MODES)
    export = sub.add_parser("export")
    export.add_argument("--kind", choices=["readings", "events"], default="readings")
    export.add_argument("--output", required=True, type=Path)
    replay = sub.add_parser("inspect-bin", help="read-only protocol inspection, never uploads")
    replay.add_argument("path", type=Path)
    cal = sub.add_parser("calibrate", help="one-step empty baseline or known-load power calibration")
    cal.add_argument("--device", default="")
    cal.add_argument("--seconds", type=float, default=5.0)
    cal.add_argument("--bin", dest="bin_path", type=Path, default=None, help="offline capture file for verification")
    cal.add_argument("--empty", action="store_true", help="measure empty/standby noise floor and DC offset")
    cal.add_argument("--watts", type=float, default=None, help="steady reference load active power in W")
    cal.add_argument("--volts", type=float, default=None, help="optional reference line voltage in V")
    cal.add_argument("--amps", type=float, default=None, help="optional reference current in A for cross-check")
    cal.add_argument("--save", action="store_true", help="save calibrated parameters to gateway.json")
    cal.add_argument("--confirm", action="store_true", help="mark live load calibration as confirmed")
    control = sub.add_parser("control", help="explicit commands to the running gateway's local socket")
    control.add_argument("--device", required=True)
    control.add_argument("--action", required=True, choices=["start-data", "stop-data", "power-on", "power-off", "query-config", "query-mode", "query-role"])
    control.add_argument("--confirm-device", default="")
    args = p.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if args.command == "inspect-bin":
        decoder = Decoder()
        with args.path.open("rb") as source:
            while data := source.read(733):
                decoder.feed(data)
        print(json.dumps({"valid_frames": decoder.good, "checksum_failures": decoder.bad,
                          "discarded_bytes": decoder.discarded, "trailing_bytes": len(decoder.buffer),
                          "note": "Protocol only; not proof of device identity, sample clock or calibration."}))
        return
    config = load(args.config)
    if args.command == "vpn-display":
        if platform.system() != "Linux" or os.geteuid() != 0:
            raise ValueError("请在树莓派上用 sudo 运行 VPN 屏幕检查")
        report = evaluate(Path(args.config), apply=args.apply)
        if not args.apply or report.get("attempted_switch"):
            print(json.dumps(report, ensure_ascii=False, indent=2))
    elif args.command in ("panel", "network", "select-at-boot"):
        if platform.system() != "Linux" or os.geteuid() != 0:
            raise ValueError("请在树莓派上用 sudo 运行网关操作")
        if args.command == "panel":
            panel(Path(args.config))
        elif args.command == "select-at-boot":
            mode, status = select_at_boot(Path(args.config))
            print(json.dumps({"mode": mode, "status": status}, ensure_ascii=False))
        else:
            online = switch(Path(args.config), args.mode)
            print("已切换：" + args.mode + ("。上行路由可用。" if online else "。暂无上行默认路由。"))
    elif args.command == "check-config":
        print("配置格式有效；设备、网络、标定和云端连接仍需现场验证。")
    elif args.command == "doctor":
        print(json.dumps({"version": __version__, "platform": platform.system(), "machine": platform.machine(),
            "mode": config["mode"], "network": config["network"]["mode"], "boot_policy": config["network"]["boot_policy"], "data_dir": config["data_dir"],
            "devices": [{"id": d["id"], "host": d["host"], "port": d["port"], "source_ip": d["source_ip"],
                         "measurement_confirmations": d["calibration"],
                         "cycle_rules_confirmed": d["washing"]["confirmed"]} for d in (device_target(device, config["network"]) for device in config["devices"])],
            "credentials_present": {name: bool(os.environ.get(name)) for name in
                {config["cloud"]["token_env"], config["n8n"]["token_env"]} |
                {d["cloud_token_env"] for d in config["devices"] if d["cloud_token_env"]}}}, ensure_ascii=False, indent=2))
    elif args.command == "run":
        Gateway(config).run(args.seconds)
    elif args.command in ("status", "export"):
        if not (Path(config["data_dir"])/"gateway.sqlite").is_file():
            raise ValueError("No acquisition database yet. Run the service first.")
        store = Store(config["data_dir"], config["max_database_mb"])
        try:
            if args.command == "status":
                print(json.dumps(store.overview(), ensure_ascii=False, indent=2))
            else:
                rows = store.export(args.kind)
                args.output.parent.mkdir(parents=True, exist_ok=True)
                with args.output.open("x", encoding="utf-8") as target:
                    os.chmod(args.output, 0o600)
                    for row in rows:
                        target.write(json.dumps(row, ensure_ascii=False)+"\n")
                print(f"Exported {len(rows)} records (JSON Lines). Original data retained.")
        finally:
            store.close()
    elif args.command == "calibrate":
        report = run_calibration(
            args.config, device_id=args.device, seconds=args.seconds, bin_path=args.bin_path,
            empty=args.empty, watts=args.watts, volts=args.volts, amps=args.amps,
            save=args.save, confirm=args.confirm,
        )
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif args.command == "control":
        request = {"device_id": args.device, "action": args.action, "confirm_device": args.confirm_device}
        result = send_control(config, request)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        if not result.get("ok"):
            return 2
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, RuntimeError, OSError) as error:
        print("操作未完成：" + str(error), file=sys.stderr)
        sys.exit(1)
