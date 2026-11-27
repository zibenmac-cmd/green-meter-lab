#!/usr/bin/env python3
"""On-device setup. Never reads credentials from this development computer."""
import getpass
import grp
import json
import os
from pathlib import Path
import shutil
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]) if Path(__file__).resolve().parent.name == "tools" else str(Path(__file__).resolve().parent))
from greenpower_gateway.config import load, validate
from greenpower_gateway.network import config_lock


def ask(label, default=""):
    value = input(f"{label} [{default}]：").strip()
    return value or default


def atomic_write(path, text, mode, gid=None):
    temporary = path.with_suffix(path.suffix+".new")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    with os.fdopen(descriptor, "w", encoding="utf-8") as target:
        target.write(text)
        target.flush()
        os.fsync(target.fileno())
    if gid is not None:
        os.chown(temporary, 0, gid)
    os.replace(temporary, path)


def main():
    if os.geteuid() != 0 or sys.platform != "linux":
        raise SystemExit("请在树莓派上使用 sudo 运行此向导。")
    path = Path("/etc/greenpower-gateway/gateway.json")
    with config_lock(path):
        configure(path)


def configure(path):
    c = load(path)
    d = c["devices"][0]
    print("首次配置只更改第一个设备的地址及云端接入，保留其他设备和标定设置。")
    d["id"] = ask("设备编号", d["id"])
    d["name"] = ask("设备显示名称", d["name"])
    d["host"] = ask("插座 IP", d["host"])
    d["port"] = int(ask("插座 TCP 端口", str(d["port"])))
    d["sample_rate_configured"] = int(ask("采样率配置值，仍需实测核对", str(d["sample_rate_configured"])))
    d["start_data_on_connect"] = ask("连接后自动发送开始采样 #，不操作供电？y/n", "n").lower() == "y"
    secrets = {}
    if ask("启用 Cloudflare 用电摘要同步？y/n", "n").lower() == "y":
        c["cloud"]["base_url"] = ask("网站地址", c["cloud"]["base_url"])
        token = getpass.getpass("此设备的采集密钥（隐藏输入，留空保留已存值）：").strip()
        if token:
            secrets[d.get("cloud_token_env") or c["cloud"]["token_env"]] = token
        c["cloud"]["enabled"] = True
    if ask("启用 n8n 事件上传？y/n", "n").lower() == "y":
        c["n8n"]["webhook_url"] = ask("n8n Production Webhook HTTPS 地址", c["n8n"]["webhook_url"])
        token = getpass.getpass("n8n 接收凭证（隐藏输入，留空保留已存值）：").strip()
        if token:
            secrets[c["n8n"]["token_env"]] = token
        c["n8n"]["enabled"] = True
    for value in secrets.values():
        if any(x in value for x in "\r\n\"'\\") or not value.isascii():
            raise ValueError("凭证含不支持的字符，请使用普通 ASCII API token")
    validate(c)
    backup = path.with_suffix(".json.backup-"+str(int(time.time())))
    shutil.copyfile(path, backup)
    os.chmod(backup, 0o600)
    atomic_write(path, json.dumps(c, ensure_ascii=False, indent=2)+"\n", 0o640, grp.getgrnam("greenpower").gr_gid)
    env_path = path.with_name("gateway.env")
    old = {}
    if env_path.exists():
        for line in env_path.read_text().splitlines():
            if "=" in line and not line.startswith("#"):
                key, value = line.split("=", 1)
                old[key] = value
    old.update({k: '"'+v+'"' for k, v in secrets.items()})
    if old:
        atomic_write(env_path, "\n".join(f"{k}={v}" for k, v in sorted(old.items()))+"\n", 0o600)
    print("配置已保存。程序未启动，未改变插座供电；确认后启动 systemd 服务。")
    print("标定、实际采样率、新鲜度和洗程规则仍需现场核对，向导不会自动确认。")


if __name__ == "__main__":
    main()
