"""Install this Pi's boot policy and private meter-side profiles."""
import json
from pathlib import Path
import secrets
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from greenpower_gateway.config import load
from greenpower_gateway.network import config_lock, save_profiles, write_config


def install_defaults(path, seed_path):
    seed = json.loads(seed_path.read_text(encoding="utf-8"))
    with config_lock(path):
        config = load(path)
        config["network"].update(boot_policy="display", mode="socket-wifi")
        for device in config["devices"]:
            device["start_data_on_connect"] = True
        network = config["network"]
        if not (network["socket_profile"] or network["hotspot_profile"]):
            save_profiles(path, config, (seed["socket_ssid"], seed["socket_psk"]),
                          (seed["hotspot_ssid"], secrets.token_urlsafe(16)), offline=True)
        else:
            write_config(path, config)


if __name__ == "__main__":
    try:
        install_defaults(Path(sys.argv[1]), Path(sys.argv[2]))
    except Exception:
        print("树莓派网关默认设备网络配置失败", file=sys.stderr)
        sys.exit(1)
