# 绿电实验室树莓派网关 0.3.2

面向树莓派 4B / 5 与 Raspberry Pi OS，使用 Python 3.11+、NetworkManager 和 systemd。树莓派长期采集并直接上传，Mac 可用于初次配置和查看。安装、切换和指令已在本机验证，实际 Wi-Fi 与继电器响应需现场核对。

数据路径：插座 Wi-Fi → 树莓派采集 → 本地 SQLite → Cloudflare 用电摘要；洗程事件可另发给老师部署的 n8n。网关不运行或调用大模型，大模型日报由云端 n8n 后续接入。

## 本版已实现

- `192.168.1.2:8266` 可配置 TCP 读取，复用实测过的 socket128 报文：每通道 128 点、16 位累加校验、流式重组与有序缺口处理。
- 电压有效值、电流有效值、有功功率与 PF 的参考换算。缺口、负功率、削顶、可疑积压、时钟跳变均暂停有效判断。
- 每台设备独立的基准、洗程、断连、恢复和疑似结束记录。启动时已在运行显示“起点未知”；重启或采集中断保留部分记录，不冒充一轮完成。
- 本地记录、持久上传队列、失败重试、验证回执后确认。修改上传目的地不会把旧队列默默发往新地址。
- 可直接匹配现有 Cloudflare `/api/ingest` 的摘要格式。未标定显示 reference；不把软件积分写成电表累计寄存器 kWh。
- n8n Webhook 事件协议及未激活的接收模板。接收端须持久化后确认事件编号，旧事件补传不得触发实时“洗完”提醒。
- Linux systemd 开机服务、状态查询、JSONL 导出、本机模拟器、只读 BIN 协议检查。
- 手动开始/停止数据与手动供电命令通道。默认不发送指令、不改变插座供电，所有继电器指令都不自动重试。

## 设备到手后怎样安装

1. 用 Raspberry Pi Imager 安装带 Python 3.11+ 的 Raspberry Pi OS。为树莓派准备适配电源和存储卡。
2. 将整个安装包解压到树莓派，例如 `~/greenpower-pi`。
3. 先配置网络，再安装。安装器不会修改系统网络、开启热点、连接校园网或保存插座 Wi-Fi 密码。
4. 在解压目录运行：

```sh
sudo bash install.sh
sudo python3 /opt/greenpower-gateway/configure.py
sudo greenpower-gateway panel
```

查看运行情况：

```sh
sudo systemctl status greenpower-gateway
sudo journalctl -u greenpower-gateway -n 60 --no-pager
sudo greenpower-gateway status
```

修改配置后需要 `sudo systemctl restart greenpower-gateway`。重启不会操作供电；进行中的洗程会标记中断。更新安装包时先停止服务，安装器保留既有配置与数据。

## 现场必须核对的项目

- 插座额定负载、接地、厂家允许的电机负载类型是否适合该洗衣机；先请厂家或实验室技术人员确认。
- 插座热点、IP、端口、128 点报文格式、实际通道含义、零点与极性。
- 配置采样率不等于硬件采样时钟已验证。默认 6400 Hz 只是待核对配置；32 点协议未作为已验证模式支持。
- 在稳定负载下用参考仪表核对电压、电流、有功功率，并用另一负载复核。不能把洗衣机铭牌最大功率填成当前实测功率。
- 报文没有硬件时间戳或连续编号，程序只能记录树莓派接收时间。需要通过真实负载变化实验核对延迟；不得把收到了字节当作已证明实时。
- 洗程规则需记录完整洗衣流程后确定。默认 50/10 W、10 秒启动保持、300 秒结束等待仅为配置示例，不是该洗衣机已验证的参数。

因此默认关闭洗程判断，三个测量确认标志均为 false。程序仍可显示/保存参考读数，但不会给出已验证的洗程状态。完成上述核对后，在 `calibration` 中分别确认 `confirmed`、`sample_rate_verified`、`freshness_verified`，再开启并确认 `washing`。只勾选配置不能替代实测。

## 两种连接模式

| 菜单 | 设备侧 USB 网卡（默认 wlan1） | 内置 Wi-Fi（默认 wlan0） |
| --- | --- | --- |
| 2 · 连接插座热点 | 加入 `Wifi_Socket_1`，读取默认 `192.168.1.2:8266` | 保留校园网连接，上传摘要 |
| 1 · 树莓派开热点 | 创建 2.4 GHz WPA2 热点。插座加入后，网关读取它在该热点下的实际 IP 和 TCP 端口 | 保留校园网连接，上传摘要 |

菜单 3 保存两组 Wi-Fi 配置，密码通过隐藏输入保存至树莓派的 NetworkManager。先用 `nmcli device status` 确认接口实际名称。USB 网卡在方案 1 中需要支持 AP 模式。方案 1 使用 NetworkManager 的 shared 模式提供 DHCP，并启用标准的 NAT 转发。部署时按校园网对热点共享的规定选用对应方案。

首次启用方案 1 时可暂留空插座 IP。按《YS8000 命令手册 1.1》，插座的 `mode:1` 使它作为 Wi-Fi 终端加入 `GreenPower-Pi`，`char:1` 让它在 TCP 层当服务器。树莓派是 Wi-Fi 热点，也是主动连接插座的 TCP 客户端。确认插座实际地址后，用菜单 4 填入 IP 和端口，建议固定地址并避免 DHCP 地址冲突。菜单 S 会显示热点侧已见的邻居地址，需核对哪一个属于插座。若插座仅支持自己开热点，使用方案 2。

切换只操作设备侧网卡。插座从终端切回自带热点时，用菜单 C 发送 `mode:0` 并按手册长按复位键重启，再选菜单 2。程序同时检查插座本地路由和上行默认路由，切换失败会尝试恢复原连接。已运行的采集服务会重启并形成新会话，已保存读数、待传数据和云端凭证沿用原配置。要改已保存的 Wi-Fi 密码，在 NetworkManager 中编辑 `greenpower-socket` 或 `greenpower-hotspot`。参阅 [Raspberry Pi 热点说明](https://www.raspberrypi.com/tutorials/host-a-hotel-wifi-hotspot/) 和 [NetworkManager 设置说明](https://www.networkmanager.dev/docs/api/latest/nm-settings-nmcli.html)。

校园网的网页登录或设备登记仍由校园网认证处理。

开机规则：接 HDMI 显示器使用方案 1，没接 HDMI 使用方案 2。菜单 3 创建两组连接时会启用该规则，已有配置可用菜单 A 启用。启动时检测连接状态，运行中插拔 HDMI 后仍可用菜单手动切换。

在菜单 1 或 2 里可直接切树莓派，也可在旧连接尚通时先用选项 B 按顺序给电表发送模式和联网设置。电表应用设置后，按手册长按复位键重启，再回到面板让软件切网并检查新读数。若电表未加入目标网络、TCP 不通或波形未通过校验，面板会显示具体等待状态。

多台插座：优先核对厂家是否支持 STA 模式及该模式的数据接口。加入同一设备网络后，给每个插座不同地址，一台树莓派可为各设备建立独立 TCP 连接。`examples/gateway-two-washers.json` 只是统一局域网的地址示例。

如果各插座只能发独立热点，且都使用 `192.168.1.2:8266`，不要直接把多个相同地址填进配置。本版会拒绝重复端点。此类场景需要独立网关实例或另外设计网络隔离，不能靠切换 SSID 连续采集。多设备吞吐、信号和硬件容量仍需实测。

`source_ip` 可绑定已配置好的本机 IPv4 地址，但它不会创建网络、配置策略路由，也不提供重复子网的自动隔离。

## VPN 远程屏幕

通过指定 VPN 直接登录 WayVNC，也可触发方案 1。升级安装会启用检测定时器，用面板 V 或 `sudo greenpower-gateway vpn-display` 查看。首次接入请参考 [MacBook VPN 屏幕操作说明](Mac通过VPN看树莓派屏幕.md)。

## 从面板发送插座指令

| 菜单 | 用途 | TCP 字节 |
| --- | --- | --- |
| 5 | 开始采集 | ASCII `#` |
| 6 | 停止采集 | ASCII `$` |
| 7 | 开启插座供电 | `manual_utf8` 全角叹号，`single_byte` ASCII `!` |
| 8 | 关闭插座供电 | `manual_utf8` 左双引号，`single_byte` ASCII 双引号 |
| 9 / M / T | 查配置、Wi-Fi 模式、TCP 角色 | ASCII `ifconfig` / `mode:?` / `char:?` |
| C | 逐条配置插座 | 支持 `mode:0/1`、`char:1`、`conn:`、`pwd:`、`ip:`、`gate:`、`mask:`、`port:` |

查询及配置前按 6 停止采集。首次配置可先选菜单 2 并启动采集服务，通过原插座热点连上它。先查询当前 `mode` 与 `char`，确认或设为 `char:1`，然后设置 `mode:1`。手册注明 `conn:` 在 `mode=1` 才生效，输入目标 SSID 后设置密码。命令名使用小写，SSID 与密码保留原大小写。每项单独发送，必要时核对回包。配置后按手册长按复位键重启，再用菜单 1 开树莓派热点并核对连接；短按会初始化配置。若某固件切换 `mode:1` 时立即断开原热点，须通过厂家提供的配置通道完成剩余设置。

菜单 R 为指定插座开启手动供电控制并选择原配置支持的两种编码。只有在插座 TCP 会话已建立且操作者输入准确设备编号后，才发送供电指令。程序报告字节是否发送，实际继电器状态由现场观察确认。查询报告回包字节数与可解析的模式、角色值。

远程管理时从校园网连接树莓派 SSH，再在终端使用面板。脚本也可一条命令切换已配置模式：

```sh
sudo greenpower-gateway network socket-wifi
sudo greenpower-gateway network pi-hotspot
```

如已安装 0.1.0，先用 `sudo systemctl stop greenpower-gateway` 停止旧采集，再运行新版安装器。安装器沿用原配置和数据目录。切换后按 G 启动服务；之后切换时会自动重启已运行的服务。

## Cloudflare 接入

向导中填写网站地址和此设备的采集密钥，启用 `cloud.enabled`。管理员访问口令不是采集密钥。凭证只在设备到手后由你隐藏输入，保存于树莓派 `/etc/greenpower-gateway/gateway.env`，权限 0600；本安装包没有任何真实密码或 API key。

多设备可分别设置 `cloud_token_env`，例如 `GML_INGEST_KEY_WASHER_01`，配合每台设备自己的采集凭证。后台已有的设备编号和电器编号需对应；`appliance_id` 留空时不伪造电器学习标签。

摘要沿用 `/api/ingest`，仅当网站确认整批读数时从队列移除。0.3.2 同时向 `/api/pilot/sync` 上报网关状态、最近采集、最近成功上传、待补传读数和洗程事件。两条接口使用同一设备编号及采集密钥。洗程事件收到确认后才从队列移除，校园网与路由器上行都使用同一个网站地址。

在网站的「洗衣机试点 → 管理」绑定树莓派配置中的设备编号，即可查看该设备的数据。确认过标定与洗程规则后，网关才会输出运行或待机判断。插座供电需要实际继电器状态回报，本版显示未知。

若要在网站采集、标注波形样本，可在短时采样期间将网关配置的 `cloud.waveforms` 设为 `true`，并使 `summary_seconds` 为 1 秒。网关发送带时间的 12 维特征和一帧 ADC 预览，采样完可关回，减少传输与本机存储。仅支持已对过的 socket128 报文，其他电表固件格式需拿到实物报文后验证。

## n8n 接入

参阅 `n8n接入说明.md`。向导可填写老师迁移后的 Production Webhook 地址和接收凭证；默认关闭，安装包不假设已获得老师平台的访问权限。

网关发送的事件包括 `cycle_started`、`cycle_suspected_finished`、`cycle_interrupted`、`device_offline`、`device_recovered`。每条有独立 `event_id`，洗程带 `cycle_id`。不同洗衣机互不共用状态。

疑似结束仍可能是长暂停、故障或衣物尚未取出，不能直接代表“空闲可用”或门锁已释放。提醒和大模型均不直接操作插座供电。

## 手动操作

服务已连接时：

```sh
sudo -u greenpower greenpower-gateway control --device washer-01 --action start-data
sudo -u greenpower greenpower-gateway control --device washer-01 --action stop-data
```

供电控制默认禁用。完成厂家参数和实物核对后，显式设置该设备 `power_control_enabled: true` 及对应编码，才能发送：

```sh
sudo -u greenpower greenpower-gateway control --device washer-01 --action power-on --confirm-device washer-01
```

`power-off` 同样要求明确确认设备。协议手册的全角字符（UTF-8）和单字节 21/22 编码两种解释均保留为可选项，尚未在树莓派上实测。发送成功只证明字节交给 TCP，不证明继电器动作。不要在执行结果不明确时反复重发。运行期间的供电操作请依据洗衣机说明书，由现场人员判断。

## 本地数据与存储空间

本机记录在 `/var/lib/greenpower-gateway/gateway.sqlite`。默认数据库配额 512 MiB，只有已获 Cloudflare 确认且早于 3 天的本地摘要会自动轮换；尚未上传的记录、事件和洗程状态保留。配额或实际磁盘空间不足时服务停止并报告，不删除待传记录。此时应先扩容或提高配额，再重启服务恢复补传；不会在队列已满时继续无界写入。设备数量增加时应调整存储和保留策略。

原始 BIN 默认不启用。如需留存波形，可开启 `raw.enabled`；每台设备默认限制 128 MiB，按 8 MiB 分段并轮换旧段。这些原始波形不自动上传 Cloudflare、n8n 或 Google Drive。

导出保留原数据：

```sh
sudo greenpower-gateway export --kind readings --output /tmp/greenpower-readings.jsonl
sudo greenpower-gateway export --kind events --output /tmp/greenpower-events.jsonl
```

不要删除数据库或上传队列来“修复连接”。`status` 中的 pending 表示待传，不能等同于云端已保存。更换接收地址或凭证变量名时，旧目的地队列会继续保留，不会自动转投新服务。

## 设备未到时先测试

在支持 Python 3.11+ 的电脑上进入此目录：

```sh
python3 -m unittest discover -s tests -v
python3 tools/demo.py --seconds 50
```

模拟器仅监听 127.0.0.1，并使用 demo- 编号、独立临时目录和明确的模拟来源。第一台模拟机包含启动、短暂停和疑似结束，第二台始终待机。模拟模式禁止连接真实插座，也禁止上传非本机地址。

只读检查原始文件，不会连接网络或改变配置：

```sh
python3 -m greenpower_gateway inspect-bin /path/to/capture.bin
```

测试详情见 `验证结果.md`。本机测试、协议回放和实物验证是不同证据，不能互相替代。

## 参考资料

- Raspberry Pi 网络和系统设置：https://www.raspberrypi.com/documentation/computers/configuration.html
- Python socket：https://docs.python.org/3/library/socket.html
- systemd 服务：https://www.freedesktop.org/software/systemd/man/systemd.service.html
- n8n Webhook：https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/

协议与初始参考系数沿用本项目已提供的 Mac 1.13.2、实测 F251D351 报文核对和已有 Cloudflare 上传格式。本包不包含用户原始采集文件、Wi-Fi 密码、管理员口令或云端凭证。
