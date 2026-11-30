/**
 * 绿电实验室 v2.5 · 洗衣房多机位、自适应洗程阶段识别、剩余时间预测 (ETA) 与稀疏轮询抽样估算核心库
 */

const MIN_ACTIVE_W = 28;
const HEATING_THRESHOLD_W = 900;
const WATER_CHANGE_MAX_W = 26;
const MIN_HISTORY_CYCLES = 3;

function percentile(sortedVals, q) {
  if (!sortedVals.length) return 0;
  const pos = (sortedVals.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sortedVals[base + 1] !== undefined
    ? sortedVals[base] + rest * (sortedVals[base + 1] - sortedVals[base])
    : sortedVals[base];
}

/**
 * 跨机型自适应洗程阶段切分（同时兼容方案一连续流与方案二稀疏轮询点序列）
 * @param {Array<{first:number, last:number, power:number, variance?:number, minPower?:number}>} points
 * @param {number} startedAt
 * @param {number|null} endedAt
 */
export function segmentWasherPhases(points, startedAt, endedAt = null) {
  if (!Array.isArray(points) || points.length < 2) {
    return { currentPhase: null, heating: false, autoMarks: [], phases: [] };
  }

  const ordered = [...points]
    .filter((p) => Number.isFinite(p.first) && Number.isFinite(p.power) && p.first >= startedAt - 60000)
    .sort((a, b) => a.first - b.first);

  if (ordered.length < 2) {
    return { currentPhase: null, heating: false, autoMarks: [], phases: [] };
  }

  // 剔除 >900W 的电加热功率后再计算该机型的电机 85 分位基准功率（兼容波轮冷水机与滚筒加热机）
  const motorPowers = ordered
    .map((p) => p.power)
    .filter((w) => w >= MIN_ACTIVE_W && w < HEATING_THRESHOLD_W)
    .sort((a, b) => a - b);

  const p85Motor = motorPowers.length ? percentile(motorPowers, 0.85) : 220;
  const p50Motor = motorPowers.length ? percentile(motorPowers, 0.5) : 120;
  // 脱水阈值随该洗衣机实际功率自适应缩放，同时要求高于洗涤中位功率以防洗涤期误判为脱水
  const spinFloorW = Math.max(95, p85Motor * 0.78, p50Motor * 1.32);

  let waterChanges = 0;
  let lowGapStart = null;
  let seenActiveBefore = false;
  let enteredSpin = false;

  const rawLabels = [];

  for (let i = 0; i < ordered.length; i++) {
    const pt = ordered[i];
    const w = pt.power;
    const prev = ordered[i - 1];

    // 若两轮询点之间存在 >=45s 间隔且前后有一侧处于低功率排水/换水区间，或连续低功率持续 >=35s
    if (w <= WATER_CHANGE_MAX_W) {
      if (lowGapStart === null) lowGapStart = pt.first;
      const lowDuration = Math.max(pt.last ?? pt.first, pt.first) - lowGapStart;
      if (seenActiveBefore && lowDuration >= 35000 && !enteredSpin) {
        // 完成一次排水换水低谷
        waterChanges += 1;
        lowGapStart = (pt.last ?? pt.first) + 1;
      }
      rawLabels.push({
        t: pt.first,
        phase: enteredSpin ? 'spin' : waterChanges > 0 ? 'rinse' : 'wash',
        heating: false,
      });
      continue;
    }

    // 从低谷恢复高功率时，检查跨越时长是否构成换水间隙（兼容稀疏轮询：例如上次采样 12W，50秒后采样恢复 130W）
    if (lowGapStart !== null && seenActiveBefore && pt.first - lowGapStart >= 35000 && !enteredSpin) {
      waterChanges += 1;
    }
    lowGapStart = null;
    seenActiveBefore = true;

    if (w >= HEATING_THRESHOLD_W) {
      rawLabels.push({ t: pt.first, phase: 'wash', heating: true });
      continue;
    }

    // 判断是否为连续单向高占空比脱水：当前点与相邻点均保持在自适应脱水阈值之上
    const neighborHigh =
      (prev && prev.power >= spinFloorW * 0.88 && prev.power < HEATING_THRESHOLD_W) ||
      (ordered[i + 1] && ordered[i + 1].power >= spinFloorW * 0.88 && ordered[i + 1].power < HEATING_THRESHOLD_W);

    const elapsedSec = (pt.first - startedAt) / 1000;
    if (w >= spinFloorW && neighborHigh && elapsedSec >= 120) {
      enteredSpin = true;
      rawLabels.push({ t: pt.first, phase: 'spin', heating: false });
    } else if (enteredSpin && w >= MIN_ACTIVE_W * 1.4) {
      rawLabels.push({ t: pt.first, phase: 'spin', heating: false });
    } else {
      // 若尚未抓到显式低谷但洗程已推进超过 12 分钟且功率较前段温和回落，也可辅助进入漂洗
      const fallbackRinse = waterChanges === 0 && elapsedSec >= 720 && w < p50Motor * 0.92;
      rawLabels.push({
        t: pt.first,
        phase: waterChanges > 0 || fallbackRinse ? 'rinse' : 'wash',
        heating: false,
      });
    }
  }

  // 合并过短抖动段并提取阶段切换点 (autoMarks)
  const autoMarks = [];
  let lastPhase = null;
  for (const item of rawLabels) {
    if (item.phase !== lastPhase) {
      autoMarks.push({ timestamp: item.t, phase: item.phase, auto: true });
      lastPhase = item.phase;
    }
  }

  const tail = rawLabels.at(-1);
  const isFinished = endedAt != null;
  return {
    currentPhase: isFinished ? null : (tail?.phase ?? null),
    heating: isFinished ? false : Boolean(tail?.heating),
    autoMarks,
    spinThresholdW: Math.round(spinFloorW),
  };
}

/**
 * 按设备独立历史洗程自学习预测剩余时间 (ETA)
 * 满 3 次有效历史完整洗程才解锁分钟级预测，绝不凭空编造倒计时
 * @param {any} activeCycle
 * @param {any[]} [historyCycles]
 * @param {string|null} [currentPhase]
 * @param {number} [nowMs]
 */
export function estimateRemainingEta(activeCycle, historyCycles = [], currentPhase = null, nowMs = Date.now()) {
  if (!activeCycle || activeCycle.outcome !== 'active' || !Number.isFinite(activeCycle.started_at)) {
    return null;
  }

  const validDurationsSec = (historyCycles || [])
    .filter(
      (c) =>
        c &&
        c.id !== activeCycle.id &&
        ['complete', 'suspected_finished'].includes(c.outcome) &&
        Number.isFinite(c.started_at) &&
        Number.isFinite(c.ended_at) &&
        c.ended_at - c.started_at >= 6 * 60 * 1000 &&
        c.ended_at - c.started_at <= 180 * 60 * 1000,
    )
    .map((c) => (c.ended_at - c.started_at) / 1000)
    .sort((a, b) => a - b);

  const elapsedSec = Math.max(0, (nowMs - activeCycle.started_at) / 1000);

  if (validDurationsSec.length < MIN_HISTORY_CYCLES) {
    return {
      ready: false,
      completedCount: validDurationsSec.length,
      requiredCount: MIN_HISTORY_CYCLES,
      elapsedMinutes: Math.round(elapsedSec / 60),
      note: `正在学习该机型时长（已积累 ${validDurationsSec.length}/${MIN_HISTORY_CYCLES} 次完整洗程）`,
    };
  }

  // 自动聚类区分该洗衣机的「快洗档 (<28分钟)」与「标准档 (>=28分钟)」
  const quickPool = validDurationsSec.filter((d) => d < 28 * 60);
  const standardPool = validDurationsSec.filter((d) => d >= 28 * 60);

  let targetPool = validDurationsSec;
  let matchedMode = '历史常见洗程';

  if (activeCycle.program === 'quick' && quickPool.length) {
    targetPool = quickPool;
    matchedMode = '快洗档';
  } else if (activeCycle.program === 'standard' && standardPool.length) {
    targetPool = standardPool;
    matchedMode = '标准档';
  } else if (elapsedSec > 24 * 60 && standardPool.length) {
    targetPool = standardPool;
    matchedMode = '标准档';
  } else if (currentPhase === 'spin' && elapsedSec < 22 * 60 && quickPool.length) {
    targetPool = quickPool;
    matchedMode = '快洗档';
  }

  const p25 = percentile(targetPool, 0.25);
  const p75 = percentile(targetPool, 0.75);
  const med = percentile(targetPool, 0.5);

  let minRemSec = Math.max(60, p25 - elapsedSec);
  let maxRemSec = Math.max(120, p75 - elapsedSec + 90);

  // 如果已经进入最后高速脱水阶段，收敛剩余时间至尾声窗口 (1~7 分钟)
  if (currentPhase === 'spin') {
    const typicalSpinTail = Math.min(420, Math.max(120, med * 0.18));
    minRemSec = Math.min(minRemSec, 120);
    maxRemSec = Math.min(maxRemSec, Math.max(180, typicalSpinTail));
  }

  const minMinutes = Math.max(1, Math.round(minRemSec / 60));
  const maxMinutes = Math.max(minMinutes + 1, Math.round(maxRemSec / 60));

  return {
    ready: true,
    completedCount: validDurationsSec.length,
    requiredCount: MIN_HISTORY_CYCLES,
    matchedMode,
    minMinutes,
    maxMinutes,
    text: `预计剩余 ${minMinutes}~${maxMinutes} 分钟`,
  };
}

/**
 * 方案二（树莓派单网卡分时轮询多插座）抽样电量外推估算
 * 当两次驻留采样间隔 >60s 且 <=maxPollGapMs 时，按前后驻留平均功率外推轮询盲区耗电，并与连续实测严格区分标记
 */
export function estimatePollingWindowEnergy(readings, startMs, endMs, maxPollGapMs = 180000) {
  if (!Array.isArray(readings) || readings.length < 2) {
    return {
      sampledSeconds: 0,
      polledSpanSeconds: 0,
      dutyRatio: 0,
      sampledKwh: 0,
      extrapolatedKwh: 0,
      hasPollingGaps: false,
    };
  }

  const rows = [...readings]
    .filter((r) => Number.isFinite(r.timestamp) && Number.isFinite(r.power) && r.power >= 0)
    .sort((a, b) => a.timestamp - b.timestamp);

  let sampledSeconds = 0;
  let bridgedGapSeconds = 0;
  let sampledKwh = 0;
  let gapExtrapolatedKwh = 0;
  let hasPollingGaps = false;

  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const cur = rows[i];
    if (cur.timestamp <= startMs || prev.timestamp >= endMs) continue;

    const left = Math.max(startMs, prev.timestamp);
    const right = Math.min(endMs, cur.timestamp);
    const dtMs = cur.timestamp - prev.timestamp;
    const clipSec = (right - left) / 1000;
    if (dtMs <= 0 || clipSec <= 0) continue;

    const avgPowerW = (prev.power + cur.power) * 0.5;
    if (dtMs <= 60000 && cur.session_id === prev.session_id) {
      sampledSeconds += clipSec;
      sampledKwh += (avgPowerW * clipSec) / 3600000;
    } else if (dtMs <= maxPollGapMs) {
      // 树莓派切 Wi-Fi 轮询其他插座产生的规律性驻留间隔
      hasPollingGaps = true;
      bridgedGapSeconds += clipSec;
      gapExtrapolatedKwh += (avgPowerW * clipSec) / 3600000;
    }
  }

  const polledSpanSeconds = sampledSeconds + bridgedGapSeconds;
  const dutyRatio = polledSpanSeconds > 0 ? sampledSeconds / polledSpanSeconds : 0;

  return {
    sampledSeconds: Math.round(sampledSeconds),
    polledSpanSeconds: Math.round(polledSpanSeconds),
    dutyRatio: Number(dutyRatio.toFixed(3)),
    sampledKwh: Number(sampledKwh.toFixed(6)),
    extrapolatedKwh: Number((sampledKwh + gapExtrapolatedKwh).toFixed(6)),
    hasPollingGaps,
  };
}
