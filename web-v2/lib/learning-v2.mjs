export const FEATURE_VERSION = 'adc-shape-v1';

export function realSocketProfile(profile) {
  return typeof profile === 'string' &&
    ['client', 'usb'].some(t => profile.startsWith(FEATURE_VERSION + '|socket128|' + t + '|')) &&
    !profile.includes('|127.') && !profile.includes('|localhost|') && !profile.includes('|::1|');
}

const FLOORS = [.15, .15, .08, .15, .08, .08, .03, .03, .03, .03, .03, .10];
const TEMPORAL_FLOORS = [.20, .20, .20, .08, .08, .06, .06, .25];
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
const distance = (a, b) => Math.sqrt(mean(a.map((x, j) => (x - b[j]) ** 2)));
const quantile = (sorted, q) => sorted.length ? sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q)))] : 0;

export const labelKey = l => l.state === 'running' ? l.applianceID + '|running' : 'shared|' + l.state;
export const stateName = s => ({ running: '运行', off: '关闭', standby: '待机' }[s] || '未知');

// Supports both 128-point (6400 Hz) and 32-point (1600 Hz YS8000) raw ADC frames.
export function features(v, i) {
  const validLen = Array.isArray(v) && Array.isArray(i) && v.length === i.length && (v.length === 128 || v.length === 32);
  if (!validLen || ![v, i].every(a => a.every(x => Number.isFinite(x) && Math.abs(x) < 32760))) {
    throw Error('学习需要 32 或 128 对无削顶的 ADC');
  }
  const n = v.length;
  const vm = mean(v), im = mean(i);
  const a = v.map(x => x - vm), b = i.map(x => x - im);
  const vr = Math.sqrt(mean(a.map(x => x * x)));
  const ir = Math.sqrt(mean(b.map(x => x * x)));
  const full = Math.sqrt(mean(i.map(x => x * x)));
  if (vr <= 5) throw Error('电压信号过小');
  const corr = ir > 1e-6 ? mean(a.map((x, j) => x * b[j])) / vr / ir : 0;
  const crest = ir > 1e-6 ? Math.max(...b.map(Math.abs)) / ir : 0;
  const dc = full > 1e-6 ? im / full : 0;
  const rough = ir > 1e-6 ? mean(b.slice(1).map((x, j) => (x - b[j]) ** 2)) / ir ** 2 : 0;
  const bands = [1, 2, 3, 4, 8].map(k => {
    let re = 0, imag = 0;
    for (let j = 0; j < n; j++) {
      const angle = 2 * Math.PI * k * j / n;
      re += b[j] * Math.cos(angle);
      imag += b[j] * Math.sin(angle);
    }
    return ir > 1e-6 ? Math.min(1, 2 * (re * re + imag * imag) / (n * n * ir * ir)) : 0;
  });
  return [Math.log1p(ir), Math.log1p(full), dc, crest, Math.max(-1, Math.min(1, corr)), rough, ...bands, Math.log1p(vr)];
}

export function validateCapture(c) {
  if (!c || typeof c.id !== 'string' || !c.label?.applianceID || typeof c.label.applianceName !== 'string' ||
      !c.label.applianceName.trim() || c.label.applianceName.length > 32 ||
      !['running', 'off', 'standby'].includes(c.label.state) || c.featureVersion !== FEATURE_VERSION ||
      c.source !== 'device_user_label' || !realSocketProfile(c.profile) ||
      !Array.isArray(c.windows) || c.windows.length < 16 || c.windows.length > 25) {
    throw Error('学习段格式或实物来源无效；不接收回环测试作为真实样本');
  }
  const start = Date.parse(c.startedAt), end = Date.parse(c.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 19000 || end - start > 26000) {
    throw Error('学习段需完整记录约 20 秒');
  }
  let previous = start;
  for (const w of c.windows) {
    const t = Date.parse(w.time);
    if (!Number.isFinite(t) || t <= previous || t > end || t - previous > 2100 || w.frames < 4 ||
        !Array.isArray(w.values) || w.values.length !== 12 || w.values.some(x => !Number.isFinite(x))) {
      throw Error('学习段存在缺失或无效窗口');
    }
    features(w.voltagePreviewADC, w.currentPreviewADC);
    previous = t;
  }
  if (end - previous > 2100) throw Error('学习段末尾缺少数据');
  return c;
}

// Greedy multi-prototype clustering so multi-mode appliances (e.g., hairdryer cold/hot, washer wash/spin)
// keep distinct tight sub-prototypes instead of collapsing into one overly wide centroid.
function buildPrototypes(captureVectors, dims, splitThreshold = 0.65, maxPrototypes = 4) {
  const clusters = [];
  for (const segVecs of captureVectors) {
    if (!segVecs.length) continue;
    const segCenter = Array.from({ length: dims }, (_, j) => mean(segVecs.map(v => v[j])));
    let best = null;
    for (const cluster of clusters) {
      const d = distance(segCenter, cluster.center);
      if (!best || d < best.d) best = { cluster, d };
    }
    if (!best || (best.d > splitThreshold && clusters.length < maxPrototypes)) {
      clusters.push({ vectors: [...segVecs], center: segCenter });
    } else {
      best.cluster.vectors.push(...segVecs);
      best.cluster.center = Array.from({ length: dims }, (_, j) => mean(best.cluster.vectors.map(v => v[j])));
    }
  }
  return clusters.map(cluster => {
    const dist = cluster.vectors.map(v => distance(v, cluster.center)).sort((a, b) => a - b);
    const q = dist[Math.floor((dist.length - 1) * .95)] ?? 0;
    return { center: cluster.center, radius: Math.max(.65, Math.min(2.5, q * 1.6 + .2)) };
  });
}

function fit(captures) {
  const all = captures.flatMap(c => c.windows.map(w => w.values));
  const avg = FLOORS.map((_, j) => mean(all.map(a => a[j])));
  const scale = FLOORS.map((f, j) => Math.max(f, Math.sqrt(mean(all.map(a => (a[j] - avg[j]) ** 2)))));
  const keys = [...new Set(captures.map(c => labelKey(c.label)))].sort();
  const classes = keys.map(key => {
    const group = captures.filter(c => labelKey(c.label) === key);
    const segVectors = group.map(c => c.windows.map(w => w.values.map((x, j) => (x - avg[j]) / scale[j])));
    const prototypes = buildPrototypes(segVectors, FLOORS.length);
    const primary = prototypes[0];
    return {
      key,
      label: group[0].label,
      center: primary.center,
      radius: primary.radius,
      prototypes,
    };
  });
  return {
    id: crypto.randomUUID(),
    featureVersion: FEATURE_VERSION,
    createdAt: new Date().toISOString(),
    profile: captures[0].profile,
    source: 'device_user_label',
    mean: avg,
    scale,
    classes,
    validation: null,
  };
}

export function predict(model, values) {
  const unknown = reason => ({ key: null, appliance: null, state: '未知', reason, distance: null });
  if (!model?.validation?.passed || !Array.isArray(values) || values.length !== 12 ||
      values.some(x => !Number.isFinite(x)) || model.mean?.length !== 12 ||
      model.scale?.some(x => !Number.isFinite(x) || x <= 0)) {
    return unknown('没有通过验证的兼容模型');
  }
  const x = values.map((v, j) => (v - model.mean[j]) / model.scale[j]);
  const ranked = model.classes.map(c => {
    const protos = Array.isArray(c.prototypes) && c.prototypes.length
      ? c.prototypes
      : [{ center: c.center, radius: c.radius }];
    let best = { distance: Infinity, radius: c.radius };
    for (const p of protos) {
      const d = distance(x, p.center);
      if (d < best.distance) best = { distance: d, radius: p.radius };
    }
    return { c, distance: best.distance, radius: best.radius };
  }).sort((a, b) => a.distance - b.distance);

  const top = ranked[0];
  if (!top || top.distance > top.radius) return unknown('与已学习样本差异较大');
  if (ranked[1] && (ranked[1].distance - top.distance < .18 || (ranked[1].distance > 0 && top.distance / ranked[1].distance > .82))) {
    return unknown('多个样本相近');
  }
  return {
    key: top.c.key,
    appliance: top.c.label.state === 'running' ? top.c.label.applianceName : null,
    applianceID: top.c.label.state === 'running' ? top.c.label.applianceID : null,
    state: stateName(top.c.label.state),
    stateCode: top.c.label.state,
    reason: '仅在已学习范围内匹配',
    distance: top.distance,
  };
}

export function train(captures, profile) {
  const compatible = captures.filter(c => c.profile === profile && !c.excluded);
  if (compatible.length > 300) throw Error('最多同时使用 300 段样本');
  if (new Set(compatible.map(c => c.id)).size !== compatible.length) throw Error('学习段编号重复');
  compatible.forEach(validateCapture);
  const groups = new Map();
  for (const c of compatible) {
    const key = labelKey(c.label);
    groups.set(key, [...(groups.get(key) || []), c]);
  }
  const eligible = [...groups].filter(([, v]) => v.length >= 3).sort(([a], [b]) => a.localeCompare(b));
  if (eligible.length < 2) throw Error('至少两类状态，每类 3 个独立采集段');
  if (eligible.length > 20) throw Error('最多学习 20 类');
  for (const [, v] of eligible) v.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const folds = Math.min(5, ...eligible.map(([, v]) => v.length));
  const totals = {}, correct = {}, rejected = {};
  for (let f = 0; f < folds; f++) {
    const test = eligible.map(([, v]) => v[f]);
    const ids = new Set(test.map(c => c.id));
    const training = eligible.flatMap(([, v]) => v).filter(c => !ids.has(c.id));
    const m = fit(training);
    m.validation = { passed: true };
    for (const c of test) {
      for (const w of c.windows) {
        const k = labelKey(c.label), r = predict(m, w.values);
        totals[k] = (totals[k] || 0) + 1;
        if (r.key === k) correct[k] = (correct[k] || 0) + 1;
        if (!r.key) rejected[k] = (rejected[k] || 0) + 1;
      }
    }
  }
  const score = mean(eligible.map(([k]) => (correct[k] || 0) / totals[k]));
  const model = fit(eligible.flatMap(([, v]) => v));
  model.validation = {
    balancedAccuracy: score,
    folds,
    total: Object.values(totals).reduce((s, x) => s + x, 0),
    passed: score >= .8,
    method: '按完整采集段留出；未知计错，不代表未知电器准确率',
    captureIDs: eligible.flatMap(([, v]) => v.map(c => c.id)),
    excludedIncompleteLabels: [...groups].filter(([, v]) => v.length < 3).map(([k]) => k),
  };
  return model;
}

// 5-second sliding majority vote so 1-second transient spikes don't reset live recognition.
export function voteWindow(history, result, windowSize = 5, minVotes = 3) {
  const nextHistory = [...(Array.isArray(history) ? history : []), result?.key || ''].slice(-windowSize);
  const counts = new Map();
  for (const k of nextHistory) {
    if (!k) continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let topKey = null, topCount = 0;
  for (const [k, count] of counts) {
    if (count > topCount) { topKey = k; topCount = count; }
  }
  const locked = topKey && topCount >= minVotes && result?.key === topKey ? result : null;
  return { history: nextHistory, match: locked, votes: topCount };
}

// Electrical + temporal feature extraction verified against data.zip multi-appliance recordings.
export function extractTemporalFeatures(samples) {
  const list = (samples || []).filter(s => s && Number.isFinite(s.power));
  if (!list.length) throw Error('缺少有效功率样本');
  const powers = list.map(s => Math.max(0, s.power));
  const sortedP = [...powers].sort((a, b) => a - b);
  const pMean = mean(powers);
  const pStd = Math.sqrt(mean(powers.map(p => (p - pMean) ** 2)));
  const p10 = quantile(sortedP, 0.10);
  const p90 = quantile(sortedP, 0.90);
  const pCv = pStd / Math.max(10, pMean);
  const pSpanRatio = (p90 - p10) / Math.max(15, p90);
  const pfs = list.map(s => s.pf).filter(v => typeof v === 'number' && Number.isFinite(v));
  const pfMean = pfs.length ? Math.max(0, Math.min(1, mean(pfs))) : 0.9;
  const qs = list.map(s => s.q).filter(v => typeof v === 'number' && Number.isFinite(v));
  const qMean = qs.length ? Math.abs(mean(qs)) : 0;
  const qRatio = qs.length ? qMean / Math.max(10, Math.hypot(pMean, qMean)) : 0;
  const thds = list.map(s => s.ithd).filter(v => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const thdMean = thds.length ? mean(thds) : 0;
  return [
    Math.log1p(pMean),
    Math.log1p(p90),
    Math.log1p(p10),
    Math.min(3, pCv),
    Math.min(1, pSpanRatio),
    pfMean,
    qRatio,
    Math.log1p(Math.min(500, thdMean)),
  ];
}

// Multi-prototype appliance classifier over electrical + temporal feature vectors.
export function trainApplianceClassifier(records, options = {}) {
  const splitThreshold = options.splitThreshold ?? 0.65;
  const maxPrototypes = options.maxPrototypes ?? 6;
  const valid = (records || []).filter(r => r && typeof r.appliance === 'string' && Array.isArray(r.vector) && r.vector.length === 8);
  if (valid.length < 2) throw Error('至少需要 2 条有效电器样本');
  const dims = 8;
  const avg = TEMPORAL_FLOORS.map((_, j) => mean(valid.map(r => r.vector[j])));
  const scale = TEMPORAL_FLOORS.map((f, j) => Math.max(f, Math.sqrt(mean(valid.map(r => (r.vector[j] - avg[j]) ** 2)))));
  const labels = [...new Set(valid.map(r => r.appliance))].sort();
  const classes = labels.map(appliance => {
    const group = valid.filter(r => r.appliance === appliance);
    const segVecs = group.map(r => [r.vector.map((x, j) => (x - avg[j]) / scale[j])]);
    const prototypes = buildPrototypes(segVecs, dims, splitThreshold, maxPrototypes);
    return { appliance, prototypes };
  });
  return { mean: avg, scale, classes };
}

export function predictAppliance(model, vector, maxDistance = 3.2) {
  if (!model?.classes?.length || !Array.isArray(vector) || vector.length !== 8) {
    return { appliance: null, distance: null };
  }
  const x = vector.map((v, j) => (v - model.mean[j]) / model.scale[j]);
  let best = { appliance: null, distance: Infinity };
  for (const cls of model.classes) {
    for (const p of cls.prototypes) {
      const d = distance(x, p.center);
      if (d < best.distance) best = { appliance: cls.appliance, distance: d };
    }
  }
  if (best.distance > maxDistance) return { appliance: null, distance: best.distance };
  return best;
}
