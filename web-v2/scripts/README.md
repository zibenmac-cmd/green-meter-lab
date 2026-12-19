# 绿电实验室虚拟电表

在仓库的 `web-v2/` 目录运行。脚本只生成模拟数据，不连接插座，也不改变电脑的 Wi-Fi。使用与网站测试相同的 Node.js 环境。

## 本机预览

以下命令均不联网，不需要密钥。单机模式按电脑 CPU 负载估算功率。洗程模式模拟不同运行阶段。三机模式可选择树莓派开热点时的并发采集，或依次连接插座热点的轮询采集。

```sh
node scripts/pc-meter-simulator.mjs --mode pc --seconds 15
node scripts/pc-meter-simulator.mjs --mode washer --seconds 60
node scripts/laundry-polling-simulator.mjs --network-mode pi-hotspot --rounds 1
node scripts/laundry-polling-simulator.mjs --network-mode socket-wifi --dwell 8 --switch-gap 3 --rounds 1
```

省略时长或轮数会持续运行，按 Ctrl+C 停止。`--dry-run` 优先于上传选项。

## 在测试站联调

1. 用管理页为每台模拟设备单独签发采集密钥。单机默认编号为 `gml-sim-pc`，可用 `--device` 指定其他 `gml-sim-` 开头的测试编号。三机编号固定为 `gml-sim-washer-01`、`gml-sim-washer-02`、`gml-sim-washer-03`。在测试站的洗衣机管理页绑定上述编号后即可查看机位。
2. 单机从环境变量 `GML_INGEST_KEY` 读取密钥。三机从 `GML_KEYS_JSON` 或 `--keys-file` 指向的 JSON 对象读取，每项以设备编号为键，密钥为值。文件请放在仓库之外，限制为仅本人可读。不要在终端参数或 Git 中保存密钥。
3. 明确指定测试站根地址并添加 `--upload`。示例只连接本机的测试服务。

```sh
node scripts/pc-meter-simulator.mjs --url http://127.0.0.1:8795 --mode washer --seconds 15 --upload
node scripts/laundry-polling-simulator.mjs --url http://127.0.0.1:8795 --network-mode pi-hotspot --rounds 1 --upload
```

上传前检查目标地址。省略 `--url` 时使用 `GML_SITE_URL`，两者都未设置时拒绝上传。上传占用 Worker 和数据库额度。三机模式额外指定 `--seed` 才会补写示例洗程，请只在隔离测试库使用。

## 数据如何区分

- 脚本先向 `/api/ingest` 发送功率、累计电量和波形特征，再向 `/api/pilot/sync` 发送状态与洗程事件。新模拟读数只使用独立设备、会话和参考精度。它们在相应机位展示，排除在实际用电合计、楼层排行、模型学习和实机掉线提醒之外。
- 旧版电脑和轮询模拟器按原会话标记识别。原记录和历史汇总口径保留，包含旧模拟数据的区间会提示。真实电表标签依据采集程序上报信息推断，不能证明硬件身份或测量精度。缺少依据的记录显示“来源待确认”。
