#!/usr/bin/env bash
set -euo pipefail
if [[ "$(uname -s)" != Linux ]]; then
  echo '安装器只用于树莓派 Linux；当前电脑可先运行 tools/demo.py 和测试。' >&2
  exit 1
fi
if [[ "$EUID" -ne 0 ]]; then
  echo '请在树莓派上运行 sudo bash install.sh。' >&2
  exit 1
fi
/usr/bin/python3 -c 'import sys; assert sys.version_info >= (3,11), "Python 3.11+ required"'
command -v systemctl >/dev/null
command -v nmcli >/dev/null
command -v ip >/dev/null
package_root="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if ! id greenpower >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/greenpower-gateway --no-create-home --shell /usr/sbin/nologin greenpower
fi
install -d -m 0755 /opt/greenpower-gateway
install -d -m 0750 -o root -g greenpower /etc/greenpower-gateway
install -d -m 0700 -o greenpower -g greenpower /var/lib/greenpower-gateway
if systemctl is-active --quiet greenpower-gateway; then
  echo '旧服务正在运行。请先手动停止，再更新安装，避免中断未核对的采集。' >&2
  exit 1
fi
cp -R "$package_root/greenpower_gateway" /opt/greenpower-gateway/
chown -R root:root /opt/greenpower-gateway
chmod -R a+rX,go-w /opt/greenpower-gateway
install -m 0644 "$package_root/deploy/greenpower-gateway.service" /etc/systemd/system/greenpower-gateway.service
install -m 0644 "$package_root/deploy/greenpower-network-boot.service" /etc/systemd/system/greenpower-network-boot.service
if [[ ! -f /etc/greenpower-gateway/gateway.json ]]; then
  install -m 0640 -o root -g greenpower "$package_root/examples/gateway.json" /etc/greenpower-gateway/gateway.json
fi
install -m 0755 "$package_root/deploy/greenpower-gateway" /usr/local/bin/greenpower-gateway
install -m 0755 "$package_root/tools/configure.py" /opt/greenpower-gateway/configure.py
install -m 0644 "$package_root/deploy/greenpower-vpn-display.service" /etc/systemd/system/greenpower-vpn-display.service
install -m 0644 "$package_root/deploy/greenpower-vpn-display.timer" /etc/systemd/system/greenpower-vpn-display.timer
systemctl daemon-reload
systemctl disable --now greenpower-vpn-display.timer 2>/dev/null || true
systemctl disable --now greenpower-vpn-display.service 2>/dev/null || true
echo '已安装，尚未启动。请配置网络和设备，再执行：'
echo 'sudo python3 /opt/greenpower-gateway/configure.py'
echo 'sudo greenpower-gateway panel'
echo '在菜单中配置 Wi-Fi、选择模式并启动采集。'
echo '安装器不更改 Wi-Fi、系统默认路由或插座供电。'
