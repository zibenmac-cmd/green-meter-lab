#!/usr/bin/env node
// 基于 Web 2.5.0 的三机模拟器。支持热点并发、单网卡轮询。
// 默认本地预览。仅在明确使用 --upload --seed 时写入虚拟洗程示例。
import { simulationClient } from './simulator-client.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { features } from '../lib/learning-v2.mjs';

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
};

const SITE_URL = getArg('--url', process.env.GML_SITE_URL || '').replace(/\/+$/, '');
const NETWORK_MODE = getArg('--network-mode', 'socket-wifi'); // 'socket-wifi' | 'pi-hotspot'
const DWELL_SECONDS = Math.max(4, Number(getArg('--dwell', '8')) || 8);
const SWITCH_WIFI_SECONDS = Math.max(1, Number(getArg('--switch-gap', '3')) || 3);
const MAX_ROUNDS = Number(getArg('--rounds', '0')) || 0;
const { preview: DRY_RUN, send } = simulationClient(SITE_URL, args);
if (!['socket-wifi','pi-hotspot'].includes(NETWORK_MODE)) throw Error('不支持的联网模式');
if (!Number.isInteger(DWELL_SECONDS) || DWELL_SECONDS > 120) throw Error('驻留时间须为 4 至 120 秒的整数');
const KEYS_FILE = getArg('--keys-file', process.env.GML_KEYS_FILE || '');
const SEED_HISTORY = args.includes('--seed') && !args.includes('--no-seed');

let keyMap = {};
if (!DRY_RUN) {
  try {
    keyMap = JSON.parse(KEYS_FILE ? fs.readFileSync(KEYS_FILE, 'utf8') : process.env.GML_KEYS_JSON || '{}');
    if (!keyMap || typeof keyMap !== 'object' || Array.isArray(keyMap)) throw Error();
  } catch {
    console.error('无法读取测试密钥表，请检查文件及 JSON 格式。');
    process.exit(1);
  }
}

const UNITS = [
  { id: 'gml-sim-washer-01', name: '1号机 · 波轮冷水', role: 'idle', kwh: 12.14 },
  { id: 'gml-sim-washer-02', name: '2号机 · 变频滚筒', role: 'spinning', kwh: 28.52 },
  { id: 'gml-sim-washer-03', name: '3号机 · 标准洗衣机', role: 'washing_cycle', kwh: 19.08 },
];

if (!DRY_RUN) {
  for (const u of UNITS) {
    if (typeof keyMap[u.id] !== 'string' || !keyMap[u.id].trim()) {
      console.error(`❌ 缺少设备 ${u.id} 的采集密钥！请通过 --keys-file 提供 JSON 密钥表或使用 --dry-run 本地预览。`);
      process.exit(1);
    }
  }
}

function snapshotCpu() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    for (const k of Object.keys(cpu.times)) total += cpu.times[k];
    idle += cpu.times.idle;
  }
  return { idle, total };
}
let prevCpu = snapshotCpu();
function readCpuRatio() {
  const cur = snapshotCpu();
  const dTotal = cur.total - prevCpu.total;
  const dIdle = cur.idle - prevCpu.idle;
  prevCpu = cur;
  return dTotal > 0 ? Math.max(0, Math.min(1, 1 - dIdle / dTotal)) : 0;
}

function synthesizeWaveform128(powerW) {
  const voltageScale = 1.935205;
  const currentScale = 0.011848;
  const vPeak = 220 * Math.SQRT2;
  const pf = powerW < 8 ? 0.55 : 0.87;
  const phase = Math.acos(pf);
  const iPeak = (powerW / (220 * pf)) * Math.SQRT2;
  const v = [];
  const i = [];
  for (let n = 0; n < 128; n++) {
    const th = (2 * Math.PI * n) / 128;
    v.push(Math.round((vPeak * Math.sin(th) + (Math.random() - 0.5) * 1.2) / voltageScale));
    i.push(Math.round((iPeak * Math.sin(th - phase) + 0.09 * iPeak * Math.sin(3 * th)) / currentScale));
  }
  return { v, i };
}

const simStartMs = Date.now();
const unitState = new Map(
  UNITS.map((u) => [
    u.id,
    {
      ...u,
      sessionId: `${u.id}-${crypto.randomUUID().slice(0, 6)}`,
      state: u.role === 'idle' ? 'standby' : 'running',
      stateAtMs: !SEED_HISTORY ? simStartMs : u.role === 'spinning' ? simStartMs - 26 * 60000 : simStartMs - 6 * 60000,
      cycleId: u.role === 'idle' || !SEED_HISTORY ? null : `cyc-${u.id}-${simStartMs}`,
      cycleStartMs: !SEED_HISTORY ? simStartMs : u.role === 'spinning' ? simStartMs - 26 * 60000 : simStartMs - 6 * 60000,
      lastCollectedMs: null,
      lastUploadedMs: null,
    },
  ]),
);

function sampleUnitPower(unit, nowMs) {
  const elapsedSec = (nowMs - simStartMs) / 1000;
  if (unit.role === 'idle') {
    return { powerW: Number((2.2 + Math.random() * 0.4).toFixed(2)), state: 'standby' };
  }
  if (unit.role === 'spinning') {
    // 2号机：持续高速脱水 4 分钟后自动洗完进入待机，直观演示「脱水中 → 空闲可洗」自动变迁！
    if (elapsedSec > 240) {
      return { powerW: Number((2.4 + Math.random() * 0.3).toFixed(2)), state: 'standby' };
    }
    const w = 368 + 26 * Math.sin(elapsedSec * 0.35) + (Math.random() - 0.5) * 9;
    return { powerW: Number(w.toFixed(2)), state: 'running' };
  }
  // 3号机：洗涤脉冲 (0~75s) -> 排水换水低谷 (75~120s) -> 漂洗脉冲 (120~210s) -> 高速脱水 (210s+) + 叠加本机真实 CPU 波动
  const cpuBoost = readCpuRatio() * 35;
  const phaseSec = elapsedSec % 300;
  if (phaseSec < 75) {
    const pulse = phaseSec % 12 < 8 ? 148 + cpuBoost : 24;
    return { powerW: Number((pulse + (Math.random() - 0.5) * 6).toFixed(2)), state: 'running' };
  }
  if (phaseSec < 120) {
    return { powerW: Number((11.5 + Math.random() * 3).toFixed(2)), state: 'running' };
  }
  if (phaseSec < 210) {
    const pulse = phaseSec % 10 < 7 ? 108 + cpuBoost * 0.6 : 22;
    return { powerW: Number((pulse + (Math.random() - 0.5) * 5).toFixed(2)), state: 'running' };
  }
  return { powerW: Number((345 + cpuBoost + (Math.random() - 0.5) * 10).toFixed(2)), state: 'running' };
}

function trackCycle(st, state, now, events) {
  if (state !== st.state || (state === 'running' && !st.cycleId)) {
    st.state = state;
    st.stateAtMs = now;
    if (state === 'running' && !st.cycleId) {
      st.cycleId = `cyc-${st.id}-${now}`;
      st.cycleStartMs = now;
      events.push({
        cycle_id: st.cycleId,
        event_type: 'cycle_started',
        occurred_at_ms: now,
        started_at_ms: now,
      });
    } else if (state !== 'running' && st.cycleId) {
      events.push({
        cycle_id: st.cycleId,
        event_type: 'cycle_suspected_finished',
        occurred_at_ms: now,
        started_at_ms: st.cycleStartMs,
        ended_at_ms: now,
      });
      st.cycleId = null;
    }
  }
}

async function postJson(path, key, body) {
  if (DRY_RUN) return;
  const res = await send(path, key, body);
  if (!res.ok) throw Error(path + ' HTTP ' + res.status);
}

// 仅写入测试机的样例，不触碰已登记的实物设备。
async function seedInitialContext() {
  if (DRY_RUN || !SEED_HISTORY) return;
  console.log('🌱 正在为 2号机 与 3号机 初始化前导轮询轨迹与历史洗程基准...');
  const now = Date.now();

  for (const unit of [unitState.get('gml-sim-washer-02'), unitState.get('gml-sim-washer-03')]) {
    const key = keyMap[unit.id];
    const events = [];

    // 3 条已完成的历史洗程（约 32~35 分钟）
    for (let h = 1; h <= 3; h++) {
      const s = now - (h * 65 + 45) * 60000;
      const e = s + (32 + h) * 60000;
      events.push({
        cycle_id: `hist-${unit.id}-${simStartMs}-${h}`,
        event_type: 'cycle_suspected_finished',
        occurred_at_ms: e,
        started_at_ms: s,
        ended_at_ms: e,
      });
    }

    // 当前进行中的洗程起点
    events.push({
      cycle_id: unit.cycleId,
      event_type: 'cycle_started',
      occurred_at_ms: unit.cycleStartMs,
      started_at_ms: unit.cycleStartMs,
    });

    // 生成过去数分钟的稀疏轮询功率点（每分钟驻留采样 2 点）
    const readings = [];
    const leadMinutes = unit.id === 'gml-sim-washer-02' ? 26 : 6;
    let kwhCursor = unit.kwh - 0.12;
    for (let m = leadMinutes; m >= 1; m--) {
      const t0 = now - m * 60000;
      let w = 150;
      if (unit.id === 'gml-sim-washer-02') {
        w = m > 16 ? 152 : m === 16 ? 12 : m > 5 ? 108 : 372;
      } else {
        w = 156 + (m % 2) * 18;
      }
      for (const offsetMs of [0, 8000]) {
        kwhCursor = Number((kwhCursor + (w * 4) / 3600000).toFixed(6));
        readings.push({
          device_id: unit.id,
          timestamp: new Date(t0 + offsetMs).toISOString(),
          session_id: `${unit.id}-seed-${m}`,
          estimated_power_w: w,
          estimated_energy_kwh: kwhCursor,
          quality: 'reference',
          state: 'running',
          state_source: 'manual',
        });
      }
    }
    unit.kwh = Math.max(unit.kwh, kwhCursor + 0.001);

    await postJson('/api/ingest', key, {
      device_id: unit.id,
      sample_rate_configured: 6400,
      readings,
      windows: [],
    });

    await postJson('/api/pilot/sync', key, {
      device_id: unit.id,
      reported_at_ms: now,
      status: {
        connection: 'receiving',
        state: 'running',
        state_at_ms: unit.stateAtMs,
        collected_at_ms: now - 5000,
        uploaded_at_ms: now,
        pending: 0,
        mode: NETWORK_MODE,
        relay: 'unknown',
      },
      events,
    });
  }

  // 初始化 1号机 为空闲待机
  const u1 = unitState.get('gml-sim-washer-01');
  await postJson('/api/ingest', keyMap[u1.id], {
    device_id: u1.id,
    sample_rate_configured: 6400,
    readings: [
      {
        device_id: u1.id,
        timestamp: new Date(now - 2000).toISOString(),
        session_id: u1.sessionId,
        estimated_power_w: 2.3,
        estimated_energy_kwh: u1.kwh,
        quality: 'reference',
        state: 'standby',
        state_source: 'manual',
      },
    ],
    windows: [],
  });
  await postJson('/api/pilot/sync', keyMap[u1.id], {
    device_id: u1.id,
    reported_at_ms: now,
    status: {
      connection: 'receiving',
      state: 'standby',
      state_at_ms: now - 1800000,
      collected_at_ms: now - 2000,
      uploaded_at_ms: now,
      pending: 0,
      mode: NETWORK_MODE,
      relay: 'unknown',
    },
    events: [],
  });

  console.log('✅ 3 台洗衣房机位初始状态已同步就绪！');
}

let stop = false;
process.on('SIGINT', () => {
  stop = true;
  console.log('\n⏹ 收到停止指令，即将退出多机模拟器...');
});

console.log(`🚀 绿电实验室 v2.5 · 洗衣房多机模拟器启动 (${NETWORK_MODE === 'socket-wifi' ? '方案2：单网卡切热点轮询' : '方案1：树莓派热点并发'})`);
if (DRY_RUN) console.log('本地预览，不会向网站上传。');
await seedInitialContext();

let round = 0;
while (!stop && (!MAX_ROUNDS || round < MAX_ROUNDS)) {
  round += 1;

  if (NETWORK_MODE === 'socket-wifi') {
    // 方案 2：树莓派单张 USB Wi-Fi 网卡依次切换连接 gml-sim-washer-01 -> gml-sim-washer-02 -> gml-sim-washer-03
    for (const u of UNITS) {
      if (stop) break;
      const st = unitState.get(u.id);
      const dwellSession = `${st.sessionId}-r${round}`;
      console.log(`\n📡 [模拟轮询] 模拟切换 Wi-Fi 连接 -> ${st.name} (${st.id})，驻留采集 ${DWELL_SECONDS} 秒...`);

      const readings = [];
      const windows = [];
      const events = [];

      for (let s = 0; s < DWELL_SECONDS && !stop; s++) {
        const now = Date.now();
        const { powerW, state } = sampleUnitPower(st, now);

        trackCycle(st, state, now, events);

        // 在轮询模式下，模拟插座硬件内部累计电表按真实时间流逝累加，同时上传本次驻留的瞬时功率与波形
        const dtHours = (st.lastCollectedMs ? Math.min(180000, now - st.lastCollectedMs) : 1000) / 3600000;
        st.kwh = Number((st.kwh + powerW * dtHours / 1000).toFixed(6));
        st.lastCollectedMs = now;
        const iso = new Date(now).toISOString();

        const { v, i } = synthesizeWaveform128(powerW);
        try {
          const feat = features(v, i);
          windows.push({ time: iso, values: feat, frames: 50, voltagePreviewADC: v, currentPreviewADC: i });
        } catch {}

        readings.push({
          device_id: st.id,
          timestamp: iso,
          session_id: dwellSession,
          estimated_power_w: powerW,
          estimated_energy_kwh: st.kwh,
          quality: 'reference',
          state: st.state,
          state_source: 'manual',
        });

        console.log(`   [${st.id}] ⚡ ${powerW.toFixed(1)} W | 状态: ${st.state} | 表底: ${st.kwh.toFixed(5)} kWh`);
        await new Promise((r) => setTimeout(r, 1000));
      }

      if (readings.length > 0) {
        try {
          await postJson('/api/ingest', keyMap[st.id], {
            device_id: st.id,
            sample_rate_configured: 6400,
            readings,
            windows,
          });
          const upNow = Date.now();
          st.lastUploadedMs = upNow;
          await postJson('/api/pilot/sync', keyMap[st.id], {
            device_id: st.id,
            reported_at_ms: upNow,
            status: {
              connection: 'receiving',
              state: st.state,
              state_at_ms: st.stateAtMs,
              collected_at_ms: st.lastCollectedMs,
              uploaded_at_ms: upNow,
              pending: 0,
              mode: 'socket-wifi',
              relay: 'unknown',
            },
            events,
          });
          console.log(`   ${DRY_RUN?'本地预览':'已上传'} ${st.name} 驻留批次 (${readings.length} 秒)，准备切换下一台插座热点 (${SWITCH_WIFI_SECONDS}s)...`);
        } catch (err) {
          process.exitCode = 1;
          console.error(`   ⚠️ ${st.id} 上传异常:`, err.message);
        }
      }

      if (!stop) {
        await new Promise((r) => setTimeout(r, SWITCH_WIFI_SECONDS * 1000));
      }
    }
  } else {
    // 方案 1：树莓派开热点，3 台插座并发连续采集 5 秒后批量同步
    const buckets = new Map(UNITS.map((u) => [u.id, { readings: [], windows: [], events: [] }]));
    for (let s = 0; s < 5 && !stop; s++) {
      const now = Date.now();
      for (const u of UNITS) {
        const st = unitState.get(u.id);
        const { powerW, state } = sampleUnitPower(st, now);
        trackCycle(st, state, now, buckets.get(u.id).events);
        st.kwh = Number((st.kwh + powerW / 3600000).toFixed(6));
        st.lastCollectedMs = now;
        const iso = new Date(now + UNITS.indexOf(u)).toISOString();
        buckets.get(u.id).readings.push({
          device_id: st.id,
          timestamp: iso,
          session_id: st.sessionId,
          estimated_power_w: powerW,
          estimated_energy_kwh: st.kwh,
          quality: 'reference',
          state: st.state,
          state_source: 'manual',
        });
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    for (const u of UNITS) {
      const st = unitState.get(u.id);
      const b = buckets.get(u.id);
      if (!b.readings.length) continue;
      await postJson('/api/ingest', keyMap[u.id], {
        device_id: st.id,
        sample_rate_configured: 6400,
        readings: b.readings,
        windows: [],
      });
      const upNow = Date.now();
      await postJson('/api/pilot/sync', keyMap[u.id], {
        device_id: st.id,
        reported_at_ms: upNow,
        status: {
          connection: 'receiving',
          state: st.state,
          state_at_ms: st.stateAtMs,
          collected_at_ms: st.lastCollectedMs,
          uploaded_at_ms: upNow,
          pending: 0,
          mode: 'pi-hotspot',
          relay: 'unknown',
        },
        events: b.events,
      });
    }
    console.log(`☁️ [方案1·热点并发] 3 台机位${DRY_RUN?'本地预览':'同步完成'} (第 ${round} 批)`);
  }
}

console.log('✅ 多机模拟器已结束。');
