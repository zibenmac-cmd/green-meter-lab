# MacBook 通过 VPN 查看树莓派桌面

树莓派使用 Raspberry Pi OS Desktop 的 WayVNC 分享桌面。MacBook 和树莓派加入同一个私有 Tailscale 网络，再用 TigerVNC 连接树莓派的 VPN 地址。已有 WireGuard 内网时可以沿用，网关默认接受 `wg0` 或 `tailscale0`。树莓派上行仍走校园 Wi-Fi 或其它可用网络。

## 1. 让两台设备进入同一个 VPN

- **树莓派**：使用 [Tailscale Linux 官方安装方式](https://tailscale.com/docs/install/linux) 安装客户端。运行 `sudo tailscale up`，用弹出的登录地址加入你的私有网络。用 `tailscale ip -4` 记下树莓派的 VPN IPv4。
- **MacBook**：按 [Tailscale macOS 官方安装指引](https://tailscale.com/docs/install/mac) 安装客户端，登录同一个私有网络。确认设备列表中能看到树莓派。

## 2. 在树莓派打开 VNC

1. 使用 Raspberry Pi OS 的 Wayland 桌面。Raspberry Pi OS 的发行版配置通常在 `/etc/wayvnc/`，自建 WayVNC 也可读取桌面用户的 `~/.config/wayvnc/config`。
2. 若已启用 WayVNC，先关闭屏幕共享。将 WayVNC 实际生效配置的 `address` 设为 **树莓派的 VPN IP**，沿用已有用户名和密码认证。 [WayVNC 配置手册](https://github.com/any1/wayvnc/blob/master/wayvnc.scd#configuration)
3. 在 VPN 连上后运行 `sudo raspi-config`，进入 **Interface Options → VNC** 启用屏幕共享。 [树莓派 VNC 官方说明](https://www.raspberrypi.com/documentation/computers/remote-access.html#screen-share-with-vnc)

示例，仅替换已生效配置里的监听地址和端口，IP 使用你自己的。

```ini
address=100.101.102.103
port=5900
```

树莓派终端运行 `sudo ss -ltn 'sport = :5900'`，确认监听地址是树莓派的 VPN IP。无屏运行时需要桌面会话处于启动状态。若 VPN 尚未上线便启动 WayVNC，等 VPN 上线后重启屏幕共享。

## 3. 在 MacBook 打开屏幕

1. 安装 [TigerVNC Viewer](https://github.com/TigerVNC/tigervnc/releases)，在连接地址栏输入 `树莓派VPN地址::5900`，如 `100.101.102.103::5900`。
2. 登录 WayVNC。使用树莓派的 VNC 登录用户名和密码。Raspberry Pi OS 的系统认证通常使用你的树莓派账号，例如 `pi`。
3. 看到桌面后，可在远程桌面的终端运行以下命令核对网关。面板的 **V** 也能查看 VPN 屏幕识别结果。

```sh
sudo greenpower-gateway vpn-display
sudo journalctl -u greenpower-vpn-display.service -n 20
```

## 4. 它怎样触发方案 1

配好两组网络且网关采集服务正在运行时，0.3.2 每约 12 秒检查一次 WayVNC 登录和 VPN 路由。符合条件的新远程桌面会话会把树莓派切到 **方案 1**。拔掉 HDMI 后如果没有远程桌面登录，下次开机按原规则走 **方案 2**。关闭远程桌面后保持当前模式，持续采集。手动切回可在网关面板按 **2**。

插座要先设为 `mode:1`、`char:1` 并能加入树莓派热点，方案 1 才能读数。远程桌面登录触发的动作是切换树莓派的设备侧网络。YS8000 设置和继电器操作从面板发出。

默认识别已认证的直连 WayVNC 客户端。VPN 已通但面板一直显示「等待 WayVNC 控制服务」时，可先确认 `wayvncctl` 已安装，再用 `sudo ss -lx` 找到 WayVNC 的控制套接字，在 `/etc/greenpower-gateway/gateway.json` 的 `network.remote_display.control_socket` 填其绝对路径。自建 WireGuard 使用其它接口名时，把该名字填到同一配置下的 `interfaces` 数组。


## 从 Mac 更新网关

下载 0.3.2 ZIP 后，可用原来的 SSH 密钥和 VPN 地址，通过 SCP 把 ZIP 传到树莓派的家目录。将下方地址换成自己的，不同文件位置也要相应调整。

```sh
scp ~/Downloads/绿电实验室树莓派网关-0.3.2.zip pi@100.101.102.103:~/
ssh pi@100.101.102.103
```

随后在树莓派终端执行。

```sh
unzip ~/绿电实验室树莓派网关-0.3.2.zip
cd ~/绿电实验室树莓派网关-0.3.2
sudo systemctl stop greenpower-gateway
sudo bash install.sh
sudo systemctl enable --now greenpower-gateway
```
