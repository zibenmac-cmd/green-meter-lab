// Adaptive washing-machine phase segmentation and ETA estimation.
// Designed for both 10s cloud power streams (YS8000 / Pi gateway) and high-rate scalar logs with optional PF.

const STEP_MS = 10_000;
const MIN_SEGMENT_MS = 30_000;
const MAX_IDLE_BASELINE_W = 45;

function stddev(values) {
  if (values.length <= 1) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * q)));
  return sorted[idx];
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Segment a washing-machine cycle into physical phases:
 * - wash (主洗), rinse (漂洗), spin (高速脱水), heat (加热), water (进/排水), idle (静置)
 *
 * @param {Array<{timestamp: number, power: number, pf?: number | null}>} points
 * @param {{ stepMs?: number, idleHintW?: number }} [options]
 */
export function segmentWashPhases(points, options = {}) {
  const stepMs = options.stepMs ?? STEP_MS;
  const valid = (points ?? [])
    .filter(p => p && Number.isFinite(p.timestamp) && Number.isFinite(p.power) && p.power >= 0)
    .sort((a, b) => a.timestamp - b.timestamp);

  if (valid.length < 3) {
    return {
      idle_w: 0,
      phases: [],
      current_phase: null,
      spin_count: 0,
      has_heating: false,
      recommended_end_timeout_s: 420,
    };
  }

  const startTs = valid[0].timestamp;
  const bucketMap = new Map();
  for (const p of valid) {
    const idx = Math.floor((p.timestamp - startTs) / stepMs);
    let bucket = bucketMap.get(idx);
    if (!bucket) {
      bucket = { idx, t: startTs + idx * stepMs, sumP: 0, maxP: -Infinity, count: 0, sumPf: 0, countPf: 0 };
      bucketMap.set(idx, bucket);
    }
    bucket.sumP += p.power;
    if (p.power > bucket.maxP) bucket.maxP = p.power;
    bucket.count += 1;
    if (typeof p.pf === 'number' && Number.isFinite(p.pf) && p.pf >= 0 && p.pf <= 1.05) {
      bucket.sumPf += p.pf;
      bucket.countPf += 1;
    }
  }

  const bins = [...bucketMap.values()]
    .sort((a, b) => a.idx - b.idx)
    .map(b => ({
      t: b.t,
      mean: b.sumP / b.count,
      max: b.maxP,
      pf: b.countPf > 0 ? b.sumPf / b.countPf : null,
    }));

  if (bins.length < 3) {
    return {
      idle_w: 0,
      phases: [],
      current_phase: null,
      spin_count: 0,
      has_heating: false,
      recommended_end_timeout_s: 420,
    };
  }

  const sortedMeans = bins.map(b => b.mean).sort((a, b) => a - b);
  const idleW = typeof options.idleHintW === 'number'
    ? Math.max(0, Math.min(MAX_IDLE_BASELINE_W, options.idleHintW))
    : Math.min(quantile(sortedMeans, 0.10), MAX_IDLE_BASELINE_W);

  // Raw per-bin classification using 60s centered context window
  const rawLabels = [];
  for (let i = 0; i < bins.length; i++) {
    const win = bins.slice(Math.max(0, i - 2), Math.min(bins.length, i + 4));
    const netMeans = win.map(x => Math.max(0, x.mean - idleW));
    const winAvg = netMeans.reduce((s, v) => s + v, 0) / netMeans.length;
    const winMax = Math.max(...win.map(x => Math.max(0, x.max - idleW)));
    const winStd = stddev(netMeans);
    const pfs = win.map(x => x.pf).filter(v => v !== null);
    const winPf = pfs.length ? pfs.reduce((s, v) => s + v, 0) / pfs.length : null;
    const curNet = Math.max(0, bins[i].mean - idleW);
    const curPf = bins[i].pf;

    let label;
    if (winAvg < 12 && winMax < 25) {
      label = 'idle';
    } else if (winAvg >= 600 || (curNet >= 650 && (curPf === null || curPf >= 0.92) && winAvg >= 450)) {
      label = 'heat';
    } else if (
      (winAvg >= 175 && winStd < 95 && (winPf === null || winPf >= 0.88)) ||
      (winAvg >= 210 && (winPf === null || winPf >= 0.90))
    ) {
      label = 'spin';
    } else if (winAvg >= 25 || winMax >= 65) {
      label = 'agitate';
    } else {
      label = 'water';
    }
    rawLabels.push(label);
  }

  // Merge consecutive identical labels
  const grouped = [];
  for (let i = 0; i < bins.length; i++) {
    const label = rawLabels[i];
    const b = bins[i];
    const prev = grouped[grouped.length - 1];
    if (prev && prev.raw === label) {
      prev.end = b.t + stepMs;
      prev.bins.push(b);
    } else {
      grouped.push({ raw: label, start: b.t, end: b.t + stepMs, bins: [b] });
    }
  }

  // Smooth tiny glitches shorter than MIN_SEGMENT_MS
  const smoothed = [];
  for (const seg of grouped) {
    const dur = seg.end - seg.start;
    const prev = smoothed[smoothed.length - 1];
    if (prev && dur < MIN_SEGMENT_MS) {
      prev.end = seg.end;
      prev.bins.push(...seg.bins);
    } else if (prev && prev.raw === seg.raw) {
      prev.end = seg.end;
      prev.bins.push(...seg.bins);
    } else {
      smoothed.push(seg);
    }
  }

  // Promote agitate -> wash (before first spin) or rinse (after first spin)
  let seenSpin = false;
  let spinCount = 0;
  let hasHeating = false;
  const phases = smoothed.map(seg => {
    let phase = seg.raw;
    if (seg.raw === 'spin') {
      seenSpin = true;
      spinCount += 1;
    } else if (seg.raw === 'heat') {
      hasHeating = true;
    } else if (seg.raw === 'agitate') {
      phase = seenSpin ? 'rinse' : 'wash';
    }
    const avgW = seg.bins.reduce((s, b) => s + b.mean, 0) / seg.bins.length;
    const maxW = Math.max(...seg.bins.map(b => b.max));
    const pfs = seg.bins.map(b => b.pf).filter(v => v !== null);
    const avgPf = pfs.length ? round2(pfs.reduce((s, v) => s + v, 0) / pfs.length) : null;
    return {
      phase,
      start: seg.start,
      end: seg.end,
      duration_s: Math.round((seg.end - seg.start) / 1000),
      avg_w: round1(avgW),
      max_w: round1(maxW),
      avg_pf: avgPf,
    };
  });

  const lastPhase = phases.length ? phases[phases.length - 1].phase : null;
  return {
    idle_w: round1(idleW),
    phases,
    current_phase: lastPhase,
    spin_count: spinCount,
    has_heating: hasHeating,
    recommended_end_timeout_s: spinCount > 0 ? 180 : 420,
  };
}

/**
 * Estimate remaining wash time for an active cycle using device history + physical spin anchor.
 *
 * @param {{ id: string, started_at: number, ended_at: number | null, outcome: string, program?: string | null } | null} cycle
 * @param {Array<{ id: string, started_at: number, ended_at: number | null, outcome: string, program?: string | null }>} historyCycles
 * @param {{ current_phase: string | null, spin_count: number } | null} phaseResult
 * @param {number} [now]
 */
export function estimateWashEta(cycle, historyCycles, phaseResult, now = Date.now()) {
  if (!cycle || cycle.outcome !== 'active' || cycle.ended_at != null) return null;

  const elapsedMin = Math.max(0, (now - cycle.started_at) / 60_000);
  const completed = (historyCycles ?? []).filter(c =>
    c && c.id !== cycle.id && ['complete','suspected_finished'].includes(c.outcome) &&
    c.ended_at != null && c.ended_at <= cycle.started_at &&
    c.ended_at - c.started_at >= 600_000 &&
    c.ended_at - c.started_at <= 14_400_000,
  );

  const byProgram = cycle.program
    ? completed.filter(c => c.program === cycle.program)
    : [];
  const pool = byProgram.length >= 3 ? byProgram : completed;
  const durations = pool.map(c => (c.ended_at - c.started_at) / 60_000).sort((a, b) => a - b);

  // Strong physical anchor: already in high-speed spin after 20+ min
  if (phaseResult?.current_phase === 'spin' && elapsedMin >= 20) {
    return {
      status: 'finishing',
      min_minutes: 1,
      max_minutes: 6,
      source: 'spin_anchor',
      sample_count: durations.length,
      required_samples: 3,
    };
  }

  if (durations.length < 3) {
    return {
      status: 'collecting',
      min_minutes: null,
      max_minutes: null,
      source: 'insufficient_samples',
      sample_count: durations.length,
      required_samples: 3,
    };
  }

  // Dynamic exclusion: drop completed cycles clearly shorter than current elapsed time
  const plausible = durations.filter(d => d >= elapsedMin - 2);
  const basis = plausible.length >= 2 ? plausible : durations;
  const p25 = quantile(basis, 0.25);
  const p50 = quantile(basis, 0.50);
  const p75 = quantile(basis, 0.75);
  if (elapsedMin >= p75) {
    return {status:'overdue', min_minutes:null, max_minutes:null, source:'overdue',
      sample_count:basis.length, required_samples:3};
  }
  const minRem = Math.max(1, Math.ceil(p25 - elapsedMin));
  const maxRem = Math.max(minRem, Math.ceil(p75 - elapsedMin));

  return {
    status: 'ready',
    min_minutes: minRem,
    max_minutes: maxRem,
    median_minutes: Math.max(1, Math.round(p50 - elapsedMin)),
    source: byProgram.length >= 3 ? 'program_history' : 'device_history',
    sample_count: basis.length,
    required_samples: 3,
  };
}
