# Antigravity → GPT 同步交接说明（2026-11-27）

本说明用于同步本次在仓库 `/Users/ahaoxiao/Documents/Codex/2026-10-05/new-chat/work/antigravity-green-meter-lab`（分支 `antigravity/greenpower`）完成的源码收敛与两项核心改进。**当前仅在本地仓库完成修改与测试，尚未改写 `outputs/` 目录、尚未写入树莓派实物，也尚未部署 Cloudflare 生产环境。**

---

## 一、仓库目录与 Git 提交基线

为方便直接用 `git diff` 逐行审阅，分支 `antigravity/greenpower` 分两步提交：
1. **基线导入提交（`aea04ca`）**：将原 `outputs/绿电实验室树莓派网关-0.3.2` 导入 `pi-gateway/`，将原 `outputs/绿电实验室Web版-2.0` 的有效代码（不含旧 Next.js 死代码与任何本地密钥文件）导入 `web-v2/`。
2. **本次改进提交（`HEAD`）**：完成 **改进 1（计量去直流偏置 + 一键现场校准 CLI）** 与 **改进 2（云端自适应降采样 + 本地 1 秒电量积分及状态同步）**。

查看完整代码变更命令：
```sh
git -C /Users/ahaoxiao/Documents/Codex/2026-10-05/new-chat/work/antigravity-green-meter-lab diff aea04ca..HEAD
```

---

## 二、本次完成的改进详情

### 改进 1：每帧交流去直流偏置（AC 耦合）+ 微弱负功率钳零 + 一键现场校准 CLI
- **涉及文件**：
  - `pi-gateway/greenpower_gateway/protocol.py`
  - `pi-gateway/greenpower_gateway/calibrate.py`（新增）
  - `pi-gateway/greenpower_gateway/config.py`
  - `pi-gateway/greenpower_gateway/__main__.py`
  - `pi-gateway/greenpower_gateway/service.py`
- **改动要点**：
  1. **周期去均值（`calibration.remove_dc: true`，默认开启）**：`socket128` 在 6400 Hz 下每帧 128 点恰为 50 Hz 的 1 个完整工频周期（20 ms）。`measure()` 现默认先减去当帧电压、电流通道均值再乘比例系数，彻底消除硬件 ADC 零点偏移与温漂（用历史实测抓包 `F251D351` 242 帧回放核验：消除电压 `+10.74`、电流 `+17.88` ADC 零漂后，空载电流由原 `~0.21 A` 降至 `0.016 A`，空载功率 `0.05 W`）。
  2. **微弱负有功功率钳零 vs 反极性保护（`calibration.negative_clamp_w: 5.0`）**：待机量化底噪或洗衣机感性电机换向瞬态落入 `[-5.0 W, 0 W)` 时平滑钳为 `0.0 W`，且单帧异常仅跳过坏帧，不再清空整秒好帧或重置 `session_id`；若出现 `< -5.0 W` 的真实大功率反相（如互感器穿反），仍抛 `ValueError` 拦截告警。
  3. **新增一键现场校准子命令 `greenpower-gateway calibrate`**：
     - 空载/待机核对：`greenpower-gateway calibrate --empty [--volts 220] [--bin FILE] [--save]`
     - 已知稳定负载一键校准：`greenpower-gateway calibrate --watts <功率计实测W> [--volts <电压V>] [--amps <电流A>] [--save] [--confirm]`
     - 自动判断电流极性 `current_sign`（`+1` / `-1`）、反推 `voltage_scale` 与 `current_scale`、核对功率因数合理区间（`0.15 ~ 1.05`）及实时采样帧率，并在 `--save` 时先备份原 `gateway.json` 再原子替换。

### 改进 2：云端自适应降采样聚合 + 树莓派本地 1 秒累加电量与状态直传
- **涉及文件**：
  - 网关侧：`pi-gateway/greenpower_gateway/service.py`、`storage.py`、`delivery.py`、`config.py`
  - 网页侧：`web-v2/lib/energy-v2.mjs`、`web-v2/worker/index.ts`、`web-v2/worker/pilot.ts`
- **改动要点**：
  1. **本地保留 1 秒明细，云端自适应降采样（降低 >90% Cloudflare D1 写入）**：
     - 本地 SQLite `readings` 表仍每秒保存 1 条完整记录；
     - 云端 `outbox` 新增自适应聚合（`cloud.active_upload_seconds: 10`，`cloud.idle_upload_seconds: 30`，`cloud.power_step_w: 15.0`；最大间隔严格 `< 60s` 以满足云端连续性窗口）：
       - 会话首帧立即入队（保证设备上线秒级可见）；
       - 功率跳变 `>= 15 W` 或状态切换时，**同时发出跳变前锚点与跳变后新点**，保证功率曲线阶跃边缘陡峭、梯形积分不产生斜坡虚增电量；
       - 运行态（`> off_w`）每 10 秒聚合 1 条，关机/待机平稳态（`<= off_w`，含洗完等待确认期）每 30 秒聚合 1 条；断连/停机 `boundary()` 前自动刷出尾部未发桶，不丢末尾秒数；
       - 开启 `cloud.waveforms: true`（二阶段 20 秒采样学习模式）时自动保持 1 秒逐帧上报，兼容云端波形窗口时间对齐校验。
  2. **本地 1 秒连续积分上报 `energy_kwh` / `estimated_energy_kwh` 与 `state`**：
     - `Processor` 在同一 `session_id` 与同一 `quality` 内按 1 秒分辨率梯形累加 `session_energy_kwh`；
     - 已标定（`calibrated`）读数随 `/api/ingest` 上传 `energy_kwh`；未标定参考（`reference`）读数上传新增字段 `estimated_energy_kwh`（保留 `energy_kwh: null`，对尚未重新部署的旧线上 Worker 100% 向后兼容不报错；升级 `web-v2` 后云端直接采用该 1 秒积分值计算参考电量，并继续诚实标记 `reference: true`）；
     - 修复原 `0.3.2` 洗程疑似结束后（`suspected_finished`）状态回落为 `unknown` 的问题，现统一按功率映射为 `off`（`<= 1.0 W`）/ `standby`（`> 1.0 W`）/ `running`，并随 `/api/ingest` 上传 `state`、`state_source: "rule"` 及 `voltage_v / current_a / power_factor`；
     - `Store.ack()` 按聚合窗口 `[window_start_ms, timestamp_ms]` 批量将覆盖到的本地 1 秒明细全部更新为 `cloud_acked = 1`，保证 3 天自动轮换正常生效。

---

## 三、测试验证结果

- **树莓派网关（`pi-gateway`，v0.3.3）**：`70 / 70` 单元测试全部通过（原 64 项 + 新增 6 项校准与降采样积分守恒测试；另修复 `network.py` 中 `zip(..., strict=True)` 使其同时兼容 Python 3.9+ 与树莓派 Python 3.11+）。
- **网页版（`web-v2`）**：核心算法与协议契约单测 `30 / 30` 通过（注：`google-auth.test.mjs` 需在有 `jose` 依赖的 `node_modules` 环境运行）。

---

## 四、后续待推进事项（供协同决策）

1. 如确认采用本版 `0.3.3` 网关与 `web-v2` 改动，可将 `pi-gateway/` 打包为 `outputs/绿电实验室树莓派网关-0.3.3(.zip)` 并同步回 `outputs/绿电实验室Web版-2.0` 后执行 Wrangler 部署。
2. 之前讨论的其余第一阶段优化项（如：① 上传失败分段诊断落盘并透传网页、② 开通云同步前历史记录补入队列、③ 移除 HDMI/VPN 自动切热点守护及放宽洗程内短时断连容忍度）暂未改动，可按优先级继续推进。
