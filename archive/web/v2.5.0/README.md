# 绿电实验室 Web 前端 (v2.5.0)

线上站点：<https://um-sdg-greenpower.pages.dev/washer>

## 2.5.0 新增与更新

- **洗衣房多机位与自适应洗程阶段切分**（`lib/laundry-v25.mjs`、`web/washer.tsx`、`web/washer.css`）：兼容波轮冷水机与带电加热滚筒机，支持连续流与树莓派单网卡稀疏 Wi-Fi 轮询采样下的自动阶段标注（洗涤 / 漂洗 / 脱水）。
- **历史洗程自学习剩余时间预测 (ETA)**：单机积累满 3 次完整洗程后自动聚类快洗/标准档并给出分钟级剩余时间区间。
- **分时轮询盲区电量外推估算**：区分驻留实测电量与切热点轮询间隙外推电量。
- **双模联调模拟器**（`scripts/laundry-polling-simulator.mjs`、`scripts/pc-meter-simulator.mjs`）：支持 `socket-wifi` 轮询模式与 `pi-hotspot` 并发模式模拟 1～3 号洗衣机及本机真实 CPU 负载功率上报。
- **单元测试扩充**（`tests/web-v2/laundry.test.mjs`）：共 27 项核心算法测试全部通过。

## 目录结构

```text
archive/web/v2.5.0/
├── web/                              # React 19 + TypeScript 前端视图层
│   ├── index.html                    # SPA 入口 HTML
│   ├── main.tsx                      # 路由分发 (/washer 与 /) + 主工作台
│   ├── washer.tsx                    # /washer 洗衣机试点与多机位监测页
│   ├── campus.tsx                    # 楼层与设备管理、节电效果对照、排行与活动模块
│   ├── auth.tsx                      # Google OAuth 与口令登录组件
│   ├── style.css                     # 主工作台基础样式
│   ├── campus.css                    # 楼层与效果模块样式
│   ├── theme-v24.css                 # 主题、实时监测与树莓派网关接入样式
│   └── washer.css                    # /washer 洗衣机监测页专属样式与响应式布局
├── lib/                              # 纯前端计算与校验核心库
│   ├── laundry-v25.mjs               # 多机位洗程阶段切分、ETA 预测与稀疏轮询电量外推
│   ├── energy-v2.mjs                 # 自然日切分、功率积分、CSV 解析与节能建议
│   ├── campus-v21.mjs                # 楼层范围筛选、前后两期等效日耗电与改善率计算
│   ├── learning-v2.mjs               # adc-shape-v1 12 维波形特征提取与留出验证分类器
│   └── power-forecast.mjs            # 岭回归自回归 AR(6) 短时 30 秒功率外推
├── scripts/                          # 树莓派网关与电表联调模拟器
│   ├── laundry-polling-simulator.mjs # 1~3 号洗衣机 Wi-Fi 轮询 / 热点并发模拟器
│   └── pc-meter-simulator.mjs        # 本机虚拟电表与单洗衣机模拟器
├── tests/web-v2/                     # 27 项核心算法单元测试
│   ├── campus.test.mjs
│   ├── energy.test.mjs
│   ├── laundry.test.mjs
│   └── learning.test.mjs
├── vite.cloudflare.config.ts         # Vite 构建与本地 /api 代理配置
├── tsconfig.web.json                 # TypeScript 配置
└── package.json
```

## 常用命令

```powershell
# 安装依赖
npm.cmd install

# 启动本地开发服务器 (http://127.0.0.1:5173/washer)
npm.cmd run dev

# 类型检查 + 生产构建 (输出至 dist/web)
npm.cmd run build

# 运行全部 27 项单元测试
npm.cmd test
```
