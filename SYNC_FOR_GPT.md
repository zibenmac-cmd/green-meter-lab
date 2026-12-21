# 绿电实验室同步记录（2026-12-21）

## 学生查询洗衣机

[洗衣房](https://um-sdg-greenpower.pages.dev/washer) 优先显示机位、位置、能否使用和预计结束时间。只有一台实机时直接展示该机。多台时可按楼层筛选、只看空闲，浏览器会记住常用楼层。扫描机身二维码后优先展示指定设备。点击「查看演示」可浏览三层六台示例机，示例不写入数据库。

- 主管理员在 [设备管理](https://um-sdg-greenpower.pages.dev/washer#management) 中填写楼层和位置。旧记录依次使用已有楼层分配和名称开头的楼层号，无法判断时标为待确认。绑定沿用原设置存储，保留旧客户端兼容性。
- 只推荐有新读数、已供电且无进行中洗程的空闲实机。离线、数据过期、洗程暂停、刚洗完不足 15 分钟和虚拟电表均不列为空闲。电表无法判断桶中是否还有衣物。
- 估时至少需要同机 3 次有效历史洗程。预计剩余上限不超过 8 分钟时才显示「快好了」。实测样本中途也会脱水，不能单靠脱水判断即将结束。超出常用时长后停止倒计时。
- 「空闲时提醒我」在当前标签页内生效。请保持洗衣房概览在前台，轮询间隔为 20 秒。页面收到更新的空闲读数后提示一次，获授权且浏览器支持时也尝试系统通知。

## 统计口径和读取开销

[节能统计](https://um-sdg-greenpower.pages.dev/washer#impact) 只向已登录的项目成员开放。按澳门时间统计截至昨天的 7 或 30 个完整自然日。能耗优先取累计电量差，其次用相邻功率积分。跳过跨会话、跨标定状态、电量倒退和超过 60 秒的间隔。高峰按已结束或推断结束的洗程开始时刻统计。

电费和碳排放均为估算。两期都已标定、覆盖率均至少 95%、覆盖率相差不超过 2 个百分点且查询未截断时，才显示相邻同期排放差。该差值还受使用次数影响。

概览只请求轻量状态。运行机位额外取最近 24 条洗程和最近两分钟内最多 96 条功率记录。统计仅在打开统计页时读取，单次合计最多取 27 万条原始读数，缓存最长 6 小时，仅限同一 Worker 实例复用。此上限不代表 D1 计费行数。未改变网关上传、定时告警和数据库结构。

## 版本与验证

本次基于 `c164f65`（阶段和估时）、`0f3c0d2`（32 点电器识别）和 `2f8c03e`（多机管理）。在 `web-v2/` 下通过 62 项单元测试、前端构建和 Worker 类型检查。隔离数据库通过采集、模拟器、权限和管理流程测试。浏览器覆盖 320 至 1366 像素宽度、扫码直达、楼层记忆和本地提醒。

现场仍需用已知实测负载标定电表、由主管理员配置并实测告警、人工标注 5 至 10 次不同程序的完整洗程。独立服务器备份尚未启用。

---

## 历史交接记录（2026-11-27 至 2026-11-30）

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

## 四、2026-11-30 联调与方案三更新

1. **树莓派 5 + YS8000 实物全链路联调通过（`25e29a7`、`ebbd4ed`）**：
   - 实物插座实际参数与早期文档存在差异：AP 为 `iSocket`，TCP 地址为 `192.168.1.1:8266`，协议为 **1600 Hz / 32 点每通道**（帧头 `68 80 00`，134 字节/帧，约 50.6 fps）。
   - 已在 `pi-gateway` 中新增 `points_per_channel: 32 | 128` 兼容支持（保持 `adc-shape-v1|socket128|client|...|1600|32` 前缀向后兼容），并在 `install.sh` 中禁用 `greenpower-vpn-display.timer` 及修复 `chmod -R a+rX,go-w`。
   - 树莓派 5 实物已部署 `0.3.3` 并接入真实插座与 Cloudflare 生产端，实测电吹风冷风一档读数稳定（`V ≈ 224.9 V`、`I ≈ 0.78 A`、`P ≈ 159 W`、`PF ≈ 0.906`、0 校验失败、`outbox` 正常清零）。
2. **网页版 `web-v2` 方案三：公开只读观测 + 两级 Google 管理员权限 + 标注人留痕**：
   - **公开只读 `/washer`（`GET /api/pilot`）**：未登录访客可直接查看洗衣机实时状态、当日电量、功率曲线和洗程记录；云端自动隐藏 `diagnostic` 与 `last_cloud_reading_at` 等内部诊断字段。
   - **两级权限（`worker/auth.ts`、`worker/index.ts`、`web/pilot.tsx`）**：
     - **主管理员（`owner`）**：由环境变量 `GOOGLE_ADMIN_EMAILS` 指定，拥有全部管理权限，新增 `/washer#management` 内的「协作成员管理」面板（读写 D1 `settings_v2['pilot_editors']`）和「采集口令签发」面板。
     - **协作成员（`editor`）**：由主管理员在网页后台动态添加/移除 Google 邮箱，支持查看设备诊断、标注洗程程序与阶段、导出 CSV；访问绑定/成员管理/采集口令/全局设置接口返回 `403`。移除后已有会话立即失效。
   - **标注体验与审计留痕（`migrations/0004_pilot_audit.sql`、`worker/pilot.ts`、`web/pilot.tsx`）**：
     - `pilot_wash_cycles` 与 `pilot_phase_marks` 新增 `updated_by TEXT` 列记录标注人邮箱；
     - 功率曲线图支持点击任意采样点自动回填阶段标注时间。
   - **验证结果**：`web-v2` 全部 `35 / 35` 单元测试通过（含新增 `pilot-roles.test.mjs`），`tsc --noEmit`（前端 + Worker）与 `vite build` 均零错误通过。**当前尚未向 Cloudflare 生产环境执行远程 D1 迁移与部署。**

---

## 五、当时的待推进事项（历史记录）

1. 确认后执行 Cloudflare 生产部署：先运行 `wrangler d1 migrations apply green-meter-lab-v2 --remote` 应用 `0004_pilot_audit.sql`，再执行 `pnpm build && wrangler deploy --config wrangler.jsonc`。
2. 现场接回真实洗衣机后，可使用 `greenpower-gateway calibrate --watts <实测瓦数> --save --confirm` 完成标定，并按需在后台添加协作成员邮箱协同标注洗程样本。
