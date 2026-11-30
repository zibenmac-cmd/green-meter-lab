#!/usr/bin/env node
/**
 * 绿电实验室 · 本机虚拟智能电表与树莓派网关模拟器 (v2.4.0 完整协议兼容：/api/ingest + /api/pilot/sync)
 *
 * 支持两种模式：
 *   1. --mode pc     读取本机真实 CPU 瞬时负载率，实时换算功率 (W)、累计电量 (kWh) 与 128 点电压/电流波形并上传
 *   2. --mode washer 模拟一台真实洗衣机洗程（洗涤 → 漂洗 → 高速脱水 → 待机），用于完整验证 /washer 页面
 *
 * 用法示例：
 *   $env:GML_INGEST_KEY="你的采集密钥"
 *   node scripts/pc-meter-simulator.mjs --device meter01 --mode pc
 */

import crypto from 'node:crypto';
import os from 'node:os';
import { features } from '../lib/learning-v2.mjs';

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
};

const SITE_URL = getArg('--url', process.env.GML_SITE_URL || 'https://um-sdg-greenpower.pages.dev').replace(/\/+$/, '');
const DEVICE_ID = getArg('--device', process.env.GML_DEVICE_ID || 'meter01');
const MODE = getArg('--mode', 'pc'); // 'pc' | 'washer'
const BATCH_SECONDS = Math.max(1, Math.min(30, Number(getArg('--batch', '5')) || 5));
const MAX_SECONDS = Number(getArg('--seconds', '0')) || 0;
const DRY_RUN = args.includes('--dry-run');
const INGEST_KEY = getArg('--key', process.env.GML_INGEST_KEY || '');

if (!DRY_RUN && !INGEST_KEY) {
  console.error('❌ 缺少采集密钥！请设置环境变量 $env:GML_INGEST_KEY="..." 或传入 --key <密钥>，或使用 --dry-run 仅在本地预览。');
  process.exit(1);
}

function snapshotCpu() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const type of Object.keys(cpu.times)) {
      total += cpu.times[type];
    }
    idle += cpu.times.idle;
  }
  return { idle, total };
}

let prevCpu = snapshotCpu();
function readCpuLoadRatio() {
  const cur = snapshotCpu();
  const dTotal = cur.total - prevCpu.total;
  const dIdle = cur.idle - prevCpu.idle;
  prevCpu = cur;
  if (dTotal <= 0) return 0;
  return Math.max(0, Math.min(1, 1 - dIdle / dTotal));
}

function synthesizeWaveform128(powerW, mode) {
  const voltageScale = 1.935205;
  const currentScale = 0.011848;
  const vPeak = 220 * Math.SQRT2;
  const pf = powerW < 8 ? 0.55 : mode === 'washer' ? 0.86 : 0.92;
  const phaseShift = Math.acos(pf);
  const iRms = powerW / (220 * pf);
  const iPeak = iRms * Math.SQRT2;

  const voltageADC = [];
  const currentADC = [];
  for (let n = 0; n < 128; n++) {
    const theta = (2 * Math.PI * n) / 128;
    const vInst = vPeak * Math.sin(theta) + (Math.random() - 0.5) * 1.5;
    const harmonic3 = mode === 'pc' ? 0.22 * iPeak * Math.sin(3 * theta) : 0.08 * iPeak * Math.sin(3 * theta);
    const iInst = iPeak * Math.sin(theta - phaseShift) + harmonic3 + (Math.random() - 0.5) * 0.03;
    voltageADC.push(Math.round(vInst / voltageScale));
    currentADC.push(Math.round(iInst / currentScale));
  }
  return { voltageADC, currentADC };
}

function simulateWasherPower(elapsedSec) {
  const t = elapsedSec % 300;
  if (t < 15 || t >= 275) {
    return { powerW: 2.4 + Math.random() * 0.5, state: 'standby' };
  }
  if (t < 120) {
    const drumOn = t % 12 < 8;
    const powerW = drumOn ? 155 + 35 * Math.sin(t * 0.9) + (Math.random() - 0.5) * 10 : 18 + Math.random() * 4;
    return { powerW: Math.max(12, powerW), state: 'running' };
  }
  if (t < 200) {
    const drumOn = t % 10 < 6;
    const powerW = drumOn ? 105 + 20 * Math.cos(t * 1.1) + (Math.random() - 0.5) * 8 : 16 + Math.random() * 3;
    return { powerW: Math.max(12, powerW), state: 'running' };
  }
  const spinProgress = Math.min(1, (t - 200) / 15);
  const powerW = 180 + spinProgress * 240 + (Math.random() - 0.5) * 14;
  return { powerW, state: 'running' };
}

const sessionId = `pc-sim-${crypto.randomUUID().slice(0, 8)}`;
const profile = `adc-shape-v1|socket128|client|192.168.1.2|8266|6400|128`;
let cumulativeKwh = 10.001;
let elapsed = 0;
const queue = [];
const pendingEvents = [];
let currentState = null;
let stateAtMs = Date.now();
let lastCollectedMs = null;
let lastUploadedMs = null;
let activeCycle = null;
let stopRequested = false;

process.on('SIGINT', () => {
  stopRequested = true;
  console.log('\n⏹ 收到停止信号，正在冲刷剩余队列...');
});

async function syncPilotStatus(connection = 'receiving') {
  if (DRY_RUN) return;
  const now = Date.now();
  const eventsBatch = pendingEvents.splice(0, 20);
  const body = {
    device_id: DEVICE_ID,
    reported_at_ms: now,
    status: {
      connection,
      state: currentState || 'running',
      state_at_ms: Math.min(stateAtMs, now),
      collected_at_ms: lastCollectedMs ? Math.min(lastCollectedMs, now) : null,
      uploaded_at_ms: lastUploadedMs ? Math.min(lastUploadedMs, now) : null,
      pending: queue.length,
      mode: 'pi-hotspot',
      relay: 'on',
    },
    events: eventsBatch,
  };

  try {
    const res = await fetch(`${SITE_URL}/api/pilot/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${INGEST_KEY}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const txt = await res.text();
      console.error(`⚠️ 网关状态同步 HTTP ${res.status}: ${txt}`);
      if (res.status >= 500) pendingEvents.unshift(...eventsBatch);
    }
  } catch (err) {
    pendingEvents.unshift(...eventsBatch);
    console.error('⚠️ 网关状态同步网络异常:', err.message);
  }
}

async function flushQueue() {
  if (!queue.length || DRY_RUN) {
    if (DRY_RUN) queue.length = 0;
    return;
  }
  const batch = queue.splice(0, 120);
  const payload = {
    device_id: DEVICE_ID,
    profile,
    sample_rate_configured: 6400,
    readings: batch.map((item) => item.reading),
    windows: batch.map((item) => item.window).filter(Boolean),
  };

  try {
    const res = await fetch(`${SITE_URL}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${INGEST_KEY}`,
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(`⚠️ 上传返回 HTTP ${res.status}: ${text}`);
      if (res.status >= 500) queue.unshift(...batch);
      return;
    }
    lastUploadedMs = Date.now();
    const data = JSON.parse(text);
    console.log(`☁️ 已同步 ${batch.length} 秒数据至 ${SITE_URL} -> 新增: ${data.inserted ?? batch.length}, 重复: ${data.duplicates ?? 0}`);
  } catch (err) {
    console.error(`⚠️ 网络异常，${batch.length} 条记录暂存本地等待重试:`, err.message);
    queue.unshift(...batch);
  }

  await syncPilotStatus('receiving');
}

console.log(`🚀 绿电实验室 · 电脑虚拟树莓派网关已启动`);
console.log(`   目标站点: ${SITE_URL}`);
console.log(`   设备编号: ${DEVICE_ID}`);
console.log(`   运行模式: ${MODE === 'pc' ? '电脑真实 CPU 负载实时功率' : '洗衣机完整洗程模拟'} ${DRY_RUN ? '(本地预览模式)' : ''}`);

await new Promise((r) => setTimeout(r, 300));
readCpuLoadRatio();

while (!stopRequested && (!MAX_SECONDS || elapsed < MAX_SECONDS)) {
  const tickStart = Date.now();
  elapsed += 1;

  let powerW = 0;
  let nextState = 'running';
  let extraInfo = '';

  if (MODE === 'pc') {
    const cpuRatio = readCpuLoadRatio();
    powerW = Number((16.0 + cpuRatio * 74.0 + (Math.random() - 0.5) * 0.8).toFixed(2));
    nextState = 'running'; // 电脑开机运行中，持续记录本次运行周期
    extraInfo = `CPU ${(cpuRatio * 100).toFixed(1)}%`;
  } else {
    const sim = simulateWasherPower(elapsed);
    powerW = Number(sim.powerW.toFixed(2));
    nextState = sim.state;
    extraInfo = `状态:${nextState}`;
  }

  if (nextState !== currentState) {
    currentState = nextState;
    stateAtMs = tickStart;
    if (nextState === 'running' && !activeCycle) {
      activeCycle = { id: `cycle-${tickStart}`, startedAt: tickStart };
      pendingEvents.push({
        cycle_id: activeCycle.id,
        event_type: 'cycle_started',
        occurred_at_ms: tickStart,
        started_at_ms: tickStart,
      });
    } else if (nextState !== 'running' && activeCycle) {
      pendingEvents.push({
        cycle_id: activeCycle.id,
        event_type: 'cycle_suspected_finished',
        occurred_at_ms: tickStart,
        started_at_ms: activeCycle.startedAt,
        ended_at_ms: tickStart,
      });
      activeCycle = null;
    }
  }

  cumulativeKwh = Number((cumulativeKwh + powerW / 3600000).toFixed(6));
  lastCollectedMs = tickStart;
  const isoNow = new Date(tickStart).toISOString();

  const { voltageADC, currentADC } = synthesizeWaveform128(powerW, MODE);
  let windowObj = null;
  try {
    const feat = features(voltageADC, currentADC);
    if (feat) {
      windowObj = {
        time: isoNow,
        values: feat,
        frames: 50,
        voltagePreviewADC: voltageADC,
        currentPreviewADC: currentADC,
      };
    }
  } catch {
    // 忽略低幅值窗口
  }

  const reading = {
    device_id: DEVICE_ID,
    timestamp: isoNow,
    session_id: sessionId,
    power_w: powerW,
    energy_kwh: cumulativeKwh,
    quality: 'calibrated',
    state: currentState,
    state_source: 'manual',
  };

  queue.push({ reading, window: windowObj });
  console.log(`[${new Date(tickStart).toLocaleTimeString('zh-CN', { hour12: false })}] ⚡ 功率: ${powerW.toFixed(1)} W | 累计: ${cumulativeKwh.toFixed(6)} kWh (${extraInfo})`);

  if (queue.length >= BATCH_SECONDS) {
    await flushQueue();
  }

  const spent = Date.now() - tickStart;
  if (!stopRequested && (!MAX_SECONDS || elapsed < MAX_SECONDS)) {
    await new Promise((r) => setTimeout(r, Math.max(50, 1000 - spent)));
  }
}

await flushQueue();
if (activeCycle) {
  const endMs = Date.now();
  pendingEvents.push({
    cycle_id: activeCycle.id,
    event_type: 'cycle_interrupted',
    occurred_at_ms: endMs,
    started_at_ms: activeCycle.startedAt,
    ended_at_ms: endMs,
  });
  await syncPilotStatus('collection_paused');
}
console.log('✅ 模拟电表已安全停止。');
