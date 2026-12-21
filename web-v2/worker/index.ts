import { washerImpact } from './washer-impact';
import { authRoute, readEditors, saveEditors, sessionInfo, sha, type AuthEnv } from './auth';
import {
  bindCollector,
  clearCollectorAuthCache,
  collectorAuthorized,
  collectorDevice,
  connectCollector,
  deleteCollectorDevice,
  listCollectorKeys,
  pairingCode,
  redeemCollector,
  revokeCollectorKey,
  saveCollectorDevice,
} from './collector';
import { bindPilot, editCycle, readPilot, syncPilot, unbindPilot } from './pilot';
import { checkOfflineAlerts, publicAlertConfig, readAlertConfig, saveAlertConfig, testAlertWebhook } from './alerts';
import { publicAddressRedirect } from '../lib/public-address.mjs';
import { campusRoute } from './campus';
import { scopeSQL } from '../lib/campus-v21.mjs';
import { SIM_PREFIX, SIM_PROFILE, simulatorDevice, readingSource, simulatedSession } from '../lib/meter-source.mjs';
import { CONFIG, dateRange, dayKey, validateConfig, validateRows, toCSV } from '../lib/energy-v2.mjs';
import { FEATURE_VERSION, realSocketProfile, validateCapture, train, predict, labelKey, features, voteWindow } from '../lib/learning-v2.mjs';

interface Env extends AuthEnv {
  ASSETS: Fetcher;
  APP_NAME: string;
}

type ReadingRow = {
  device_id: string;
  timestamp: number;
  session_id: string;
  power: number | null;
  energy: number | null;
  quality: string;
  appliance_id: string | null;
  state: string;
};

type PlacementRow = {
  device_id: string;
  floor_id: string;
  valid_from: number;
  valid_to: number | null;
};

const enc = new TextEncoder(),
  now = () => Date.now();

const META_TTL = 60_000;
const ANALYTICS_TTL = 30_000;
const ANALYTICS_MAX = 32;
const PUBLIC_PILOT_MAX = 64;
const FLOOR_CACHE_MAX = 256;
const MODEL_CACHE_MAX = 64;

let configCache = new WeakMap<D1Database, { expires: number; value: any }>();
let catalogCache = new WeakMap<D1Database, { expires: number; value: any[] }>();
let floorCache = new WeakMap<D1Database, Map<string, { expires: number; isFloor: boolean }>>();
let modelCache = new WeakMap<D1Database, Map<string, { expires: number; value: any }>>();
let publicPilotCache = new WeakMap<D1Database, Map<string, { expires: number; data: any }>>();
let analyticsCache = new WeakMap<D1Database, Map<string, { expires: number; payload: any }>>();
let effectsCache = new WeakMap<D1Database, Map<string, { expires: number; payload: any }>>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.size >= max && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function clearConfigCache(db?: D1Database) {
  if (!db) configCache = new WeakMap();
  else configCache.delete(db);
}
export function clearCatalogCache(db?: D1Database) {
  if (!db) catalogCache = new WeakMap();
  else catalogCache.delete(db);
}
export function clearFloorCache(db?: D1Database) {
  if (!db) floorCache = new WeakMap();
  else floorCache.delete(db);
}
export function clearModelCache(db?: D1Database) {
  if (!db) modelCache = new WeakMap();
  else modelCache.delete(db);
}
export function clearPublicPilotCache(db?: D1Database) {
  if (!db) publicPilotCache = new WeakMap();
  else publicPilotCache.delete(db);
}
export function clearAnalyticsCache(db?: D1Database) {
  if (!db) analyticsCache = new WeakMap();
  else analyticsCache.delete(db);
}
export function clearEffectsCache(db?: D1Database) {
  if (!db) effectsCache = new WeakMap();
  else effectsCache.delete(db);
}
export function clearIndexCaches(db?: D1Database) {
  clearConfigCache(db);
  clearCatalogCache(db);
  clearFloorCache(db);
  clearModelCache(db);
  clearPublicPilotCache(db);
  clearAnalyticsCache(db);
  clearEffectsCache(db);
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers } });
}

async function body(req: Request) {
  if (Number(req.headers.get('content-length') || 0) > 4000000) throw Error('提交最大 4 MB');
  const t = await req.text();
  if (enc.encode(t).length > 4000000) throw Error('提交最大 4 MB');
  return JSON.parse(t);
}

async function config(env: { DB: D1Database }) {
  const t = now();
  const cached = configCache.get(env.DB);
  if (cached && cached.expires > t) return cached.value;
  const row = await env.DB.prepare("SELECT value FROM settings_v2 WHERE id='config'").first<{ value: string }>();
  const value = row ? { ...CONFIG, ...JSON.parse(row.value) } : CONFIG;
  configCache.set(env.DB, { expires: t + META_TTL, value });
  return value;
}

async function catalog(env: { DB: D1Database }) {
  const t = now();
  const cached = catalogCache.get(env.DB);
  if (cached && cached.expires > t) return cached.value;
  const value = (await env.DB.prepare('SELECT * FROM appliances_v2 ORDER BY created_at').all()).results;
  catalogCache.set(env.DB, { expires: t + META_TTL, value });
  return value;
}

async function isFloorDevice(env: { DB: D1Database }, device: string): Promise<boolean> {
  const t = now();
  let dbMap = floorCache.get(env.DB);
  const cached = dbMap?.get(device);
  if (cached && cached.expires > t) return cached.isFloor;
  const isFloor = !!(await env.DB.prepare("SELECT id FROM devices_v21 WHERE id=? AND kind='floor'").bind(device).first());
  if (!dbMap) {
    dbMap = new Map();
    floorCache.set(env.DB, dbMap);
  }
  setBounded(dbMap, device, { expires: t + META_TTL, isFloor }, FLOOR_CACHE_MAX);
  return isFloor;
}

async function setting(env: { DB: D1Database }, id: string, value: unknown) {
  await env.DB.prepare('INSERT INTO settings_v2(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
    .bind(id, JSON.stringify(value))
    .run();
}

async function captureList(env: { DB: D1Database }) {
  const rows = (
    await env.DB.prepare('SELECT payload,excluded FROM captures_v2 ORDER BY created_at DESC LIMIT 300').all<{
      payload: string;
      excluded: number;
    }>()
  ).results;
  return rows.map((x) => ({ ...JSON.parse(x.payload), excluded: !!x.excluded }));
}

async function currentModel(env: { DB: D1Database }, profile: string) {
  const t = now();
  let dbMap = modelCache.get(env.DB);
  const cached = dbMap?.get(profile);
  if (cached && cached.expires > t) return cached.value;

  const raw = await env.DB.prepare('SELECT payload FROM models_v2 WHERE profile=? ORDER BY created_at DESC LIMIT 1')
    .bind(profile)
    .first<{ payload: string }>();
  let result: any = null;
  if (raw) {
    const m = JSON.parse(raw.payload);
    if (m.validation?.passed) {
      const active = (await captureList(env)).filter((c) => c.profile === profile && !c.excluded);
      const groups = new Map<string, any[]>();
      for (const c of active) {
        const k = labelKey(c.label);
        groups.set(k, [...(groups.get(k) || []), c]);
      }
      const ids = [...groups.values()]
        .filter((v) => v.length >= 3)
        .flat()
        .map((c) => c.id)
        .sort();
      const expected = [...(m.validation.captureIDs || [])].sort();
      if (JSON.stringify(ids) === JSON.stringify(expected)) result = m;
    }
  }
  if (!dbMap) {
    dbMap = new Map();
    modelCache.set(env.DB, dbMap);
  }
  setBounded(dbMap, profile, { expires: t + META_TTL, value: result }, MODEL_CACHE_MAX);
  return result;
}

async function live(env: { DB: D1Database }, scope?: URLSearchParams) {
  const rows = (
    await env.DB.prepare(
      `SELECT payload,received_at FROM (SELECT *,CAST(json_extract(payload,'$.timestamp')AS INTEGER)AS timestamp FROM live_v2)r ${scope ? 'WHERE ' + scopeSQL(scope, 'r') : ''} ORDER BY received_at DESC`,
    ).all<{ payload: string; received_at: number }>()
  ).results;
  const cutoff = now() - 60000;
  return rows.map((r) => {
    const payload = JSON.parse(r.payload);
    return { ...payload, data_source: readingSource(payload), received_at: r.received_at };
  }).sort((a, b) => {
    // A new simulator should not displace a currently reporting physical gateway.
    const priority = (entry: any) => entry.data_source !== 'simulator' && entry.timestamp >= cutoff ? 0 : 1;
    return priority(a) - priority(b);
  });
}

async function importRows(env: { DB: D1Database }, input: unknown) {
  const rows = validateRows(input);
  if (rows.length > 10000) throw Error('最多导入 10000 条，请分批');
  const known = new Set((await catalog(env)).map((a) => a.id));
  for (const r of rows) {
    if (r.appliance_id && !known.has(r.appliance_id)) throw Error('记录中的电器尚未登记，请先新增电器并选择相同编号');
  }
  let inserted = 0;
  for (let j = 0; j < rows.length; j += 100) {
    const result = await env.DB.batch(
      rows
        .slice(j, j + 100)
        .map((r) =>
          env.DB.prepare(
            'INSERT INTO readings_v2(device_id,timestamp,session_id,power,energy,quality,appliance_id,state,state_source)VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(device_id,timestamp) DO NOTHING',
          ).bind(r.device_id, r.timestamp, r.session_id, r.power, r.energy, r.quality, r.appliance_id, r.state, r.state_source),
        ),
    );
    inserted += result.reduce((s, r) => s + (r.meta.changes || 0), 0);
  }
  return { inserted, duplicates: rows.length - inserted };
}

export function cte(start: number, end: number, filter = '1=1') {
  return `WITH ordered AS(SELECT *,LAG(timestamp) OVER w AS prev,LAG(session_id) OVER w AS prev_session,LAG(power) OVER w AS pp,LAG(energy) OVER w AS pe,LAG(quality) OVER w AS pq,LAG(appliance_id) OVER w AS aid,LAG(state) OVER w AS ps FROM readings_v2 WHERE NOT (device_id GLOB 'gml-sim-*' AND session_id GLOB 'gml-sim-*') AND timestamp>=${start - 60000} AND timestamp<=${end + 60000} WINDOW w AS(PARTITION BY device_id ORDER BY timestamp)),spans AS(SELECT *,MAX(prev,${start}) AS s,MIN(timestamp,${end}) AS e,CASE WHEN energy IS NOT NULL AND pe IS NOT NULL THEN (energy-pe)/(timestamp-prev) ELSE (CASE WHEN appliance_id IS aid AND state=ps THEN(power+pp)*0.5 ELSE pp END)/3600000000 END AS density FROM ordered WHERE prev IS NOT NULL AND timestamp>prev AND timestamp-prev<=60000 AND session_id=prev_session AND quality=pq AND(energy IS NULL OR pe IS NULL OR energy>=pe) AND prev<${end} AND timestamp>${start} AND (${filter})),split AS(SELECT *,MIN(e,(CAST((s+28800000)/86400000 AS INTEGER)+1)*86400000-28800000) AS edge FROM spans),segments AS(SELECT device_id,prev,timestamp,aid,ps,pq,power,pp,s AS a,edge AS b,density FROM split WHERE edge>s UNION ALL SELECT device_id,prev,timestamp,aid,ps,pq,power,pp,edge AS a,e AS b,density FROM split WHERE e>edge)`;
}

export async function analytics(req: Request, env: { DB: D1Database }) {
  const p = new URL(req.url).searchParams;
  const { start, end } = dateRange(p.get('from') || '', p.get('to') || '');
  // Validate level and floor parameters using scopeSQL before cache lookup.
  scopeSQL(p, 'ordered', true);
  const level = p.get('level') || 'appliance';
  const floor = p.get('floor') || '';
  const cacheKey = `${start}|${end}|${level}|${floor}`;
  const t = now();
  let dbCache = analyticsCache.get(env.DB);
  const cached = dbCache?.get(cacheKey);
  if (cached && cached.expires > t) {
    return json(cached.payload);
  }
  if (cached) dbCache?.delete(cacheKey);

  const cfg = await config(env);
  const bucket = Math.max(60000, Math.ceil((end - start) / 60000000) * 60000);
  const [readingsRes, appliances, latest, devicesRes, placementsRes, floorsRes] = await Promise.all([
    env.DB.prepare(
      'SELECT device_id,timestamp,session_id,power,energy,quality,appliance_id,state FROM readings_v2 WHERE timestamp>=? AND timestamp<=? ORDER BY device_id,timestamp',
    )
      .bind(start - 60000, end + 60000)
      .all<ReadingRow>(),
    catalog(env),
    live(env, p),
    env.DB.prepare('SELECT id,kind FROM devices_v21').all<{ id: string; kind: string }>(),
    env.DB.prepare('SELECT device_id,floor_id,valid_from,valid_to FROM placements_v21').all<PlacementRow>(),
    env.DB.prepare("SELECT id,printf('第 %d 层',number)AS name FROM floors_v21").all<{ id: string; name: string }>(),
  ]);

  const deviceKind = new Map(devicesRes.results.map((d) => [d.id, d.kind]));
  const placementsByDevice = new Map<string, PlacementRow[]>();
  for (const pl of placementsRes.results) {
    const arr = placementsByDevice.get(pl.device_id);
    if (arr) arr.push(pl);
    else placementsByDevice.set(pl.device_id, [pl]);
  }
  const floorNames = new Map(floorsRes.results.map((f) => [f.id, f.name]));

  const matchesScope = (deviceId: string, at: number, ts: number, interval: boolean): boolean => {
    if ((deviceKind.get(deviceId) ?? 'appliance') !== level) return false;
    if (!floor) return true;
    const list = placementsByDevice.get(deviceId);
    if (!list) return false;
    if (interval) {
      return list.some((pl) => pl.floor_id === floor && pl.valid_from <= at && (pl.valid_to === null || pl.valid_to >= ts));
    }
    return list.some((pl) => pl.floor_id === floor && pl.valid_from <= at && (pl.valid_to === null || pl.valid_to > at));
  };

  const findPlacementFloor = (deviceId: string, prevTs: number, currTs: number): string | null => {
    const list = placementsByDevice.get(deviceId);
    if (!list) return null;
    const pl = list.find((item) => item.valid_from <= prevTs && (item.valid_to === null || item.valid_to >= currTs));
    return pl ? pl.floor_id : null;
  };

  const dailyMap = new Map<string, { date: string; kwh: number; seconds: number; reference_kwh: number }>();
  const appsMap = new Map<
    string,
    {
      id: string;
      kwh: number;
      covered_seconds: number;
      running_seconds: number;
      high_seconds: number;
      unknown_seconds: number;
      standby_kwh: number;
      reference_seconds: number;
      peak: number | null;
    }
  >();
  const seriesMap = new Map<number, { timestamp: number; sum: number; count: number; peak: number | null }>();
  const locationsMap = new Map<string, { id: string; name: string; kwh: number; seconds: number }>();

  let records = 0;
  let simulatedRecords = 0;
  let excludedSimulatorRecords = 0;
  let gaps = 0;
  let resets = 0;
  let prev: ReadingRow | null = null;

  for (const curr of readingsRes.results) {
    if (prev && prev.device_id !== curr.device_id) prev = null;
    // Dedicated simulator sessions never enter campus totals or rankings.
    // Keep legacy totals intact and flag intervals containing old test data.
    if (curr.device_id.startsWith(SIM_PREFIX) && curr.session_id.startsWith(SIM_PREFIX)) {
      if (curr.timestamp >= start && curr.timestamp < end && matchesScope(curr.device_id, curr.timestamp, curr.timestamp, false)) {
        excludedSimulatorRecords++;
      }
      prev = null;
      continue;
    }

    if (curr.timestamp >= start && curr.timestamp < end && matchesScope(curr.device_id, curr.timestamp, curr.timestamp, false)) {
      records += 1;
      if (simulatedSession(curr.session_id)) simulatedRecords++;
      if (prev !== null) {
        if (curr.timestamp - prev.timestamp > 60000 || curr.session_id !== prev.session_id || curr.quality !== prev.quality) {
          gaps += 1;
        }
        if (curr.energy !== null && prev.energy !== null && curr.energy < prev.energy) {
          resets += 1;
        }
      }
      const bKey = Math.trunc(curr.timestamp / bucket) * bucket;
      let sEntry = seriesMap.get(bKey);
      if (!sEntry) {
        sEntry = { timestamp: bKey, sum: 0, count: 0, peak: null };
        seriesMap.set(bKey, sEntry);
      }
      if (curr.power !== null && Number.isFinite(curr.power)) {
        sEntry.sum += curr.power;
        sEntry.count += 1;
        sEntry.peak = sEntry.peak === null ? curr.power : Math.max(sEntry.peak, curr.power);
      }
    }

    if (
      prev !== null &&
      curr.timestamp > prev.timestamp &&
      curr.timestamp - prev.timestamp <= 60000 &&
      curr.session_id === prev.session_id &&
      curr.quality === prev.quality &&
      (curr.energy === null || prev.energy === null || curr.energy >= prev.energy) &&
      prev.timestamp < end &&
      curr.timestamp > start &&
      matchesScope(curr.device_id, prev.timestamp, curr.timestamp, true)
    ) {
      const s = Math.max(prev.timestamp, start);
      const e = Math.min(curr.timestamp, end);
      const currPower = curr.power ?? 0;
      const prevPower = prev.power ?? 0;
      const density =
        curr.energy !== null && prev.energy !== null
          ? (curr.energy - prev.energy) / (curr.timestamp - prev.timestamp)
          : (curr.appliance_id === prev.appliance_id && curr.state === prev.state ? (currPower + prevPower) * 0.5 : prevPower) /
            3_600_000_000;
      const edge = Math.min(e, (Math.trunc((s + 28_800_000) / 86_400_000) + 1) * 86_400_000 - 28_800_000);
      const locFloorId = findPlacementFloor(curr.device_id, prev.timestamp, curr.timestamp);
      const locName = locFloorId ? floorNames.get(locFloorId) : undefined;
      const aidKey = prev.appliance_id === null ? '__NULL__' : prev.appliance_id;
      const aidValue = prev.appliance_id ?? 'unknown';
      const isRef = prev.quality === 'reference';
      const prevState = prev.state;
      const prevRawPower = prev.power;

      const addSegment = (a: number, b: number) => {
        const dtMs = b - a;
        const segKwh = dtMs * density;
        const sec = dtMs / 1000;
        const date = dayKey(a);

        let dEntry = dailyMap.get(date);
        if (!dEntry) {
          dEntry = { date, kwh: 0, seconds: 0, reference_kwh: 0 };
          dailyMap.set(date, dEntry);
        }
        dEntry.kwh += segKwh;
        dEntry.seconds += sec;
        if (isRef) dEntry.reference_kwh += segKwh;

        let aEntry = appsMap.get(aidKey);
        if (!aEntry) {
          aEntry = {
            id: aidValue,
            kwh: 0,
            covered_seconds: 0,
            running_seconds: 0,
            high_seconds: 0,
            unknown_seconds: 0,
            standby_kwh: 0,
            reference_seconds: 0,
            peak: null,
          };
          appsMap.set(aidKey, aEntry);
        }
        aEntry.kwh += segKwh;
        aEntry.covered_seconds += sec;
        if (prevState === 'running') aEntry.running_seconds += sec;
        if (prevRawPower !== null && prevRawPower >= cfg.threshold) aEntry.high_seconds += sec;
        if (prevState === 'unknown') aEntry.unknown_seconds += sec;
        if (prevState === 'off' || prevState === 'standby') aEntry.standby_kwh += segKwh;
        if (isRef) aEntry.reference_seconds += sec;
        if (prevRawPower !== null && Number.isFinite(prevRawPower)) {
          aEntry.peak = aEntry.peak === null ? prevRawPower : Math.max(aEntry.peak, prevRawPower);
        }

        if (locFloorId && locName) {
          let lEntry = locationsMap.get(locFloorId);
          if (!lEntry) {
            lEntry = { id: locFloorId, name: locName, kwh: 0, seconds: 0 };
            locationsMap.set(locFloorId, lEntry);
          }
          lEntry.kwh += segKwh;
          lEntry.seconds += sec;
        }
      };

      if (edge > s) addSegment(s, edge);
      if (e > edge) addSegment(edge, e);
    }

    prev = curr;
  }

  const days = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const names = new Map(appliances.map((a) => [a.id, a]));
  const list = [...appsMap.values()].map((a) => ({ ...a, ...(names.get(a.id) || { name: '未标记电器', rated_power: 0 }) }));
  const series = [...seriesMap.values()]
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((b) => ({ timestamp: b.timestamp, power: b.count ? b.sum / b.count : null, peak: b.peak }));
  const locations = [...locationsMap.values()].sort((a, b) => b.kwh - a.kwh);
  const quality = { records, gaps: records > 0 ? gaps : null, resets: records > 0 ? resets : null };

  const payload = {
    daily: days,
    appliances: list,
    kwh: days.reduce((s, d) => s + d.kwh, 0),
    reference_kwh: days.reduce((s, d) => s + d.reference_kwh, 0),
    covered_seconds: days.reduce((s, d) => s + d.seconds, 0),
    peak: Math.max(0, ...list.map((a: any) => a.peak ?? 0)),
    ...quality,
    simulated_records: simulatedRecords,
    excluded_simulator_records: excludedSimulatorRecords,
    series,
    locations,
    live: latest,
    config: cfg,
  };

  if (!dbCache) {
    dbCache = new Map();
    analyticsCache.set(env.DB, dbCache);
  }
  setBounded(dbCache, cacheKey, { expires: t + ANALYTICS_TTL, payload }, ANALYTICS_MAX);
  return json(payload);
}

async function ingest(req: Request, env: Env) {
  const input = await body(req),
    raw = input.readings;
  if (!Array.isArray(raw) || raw.length > 120) throw Error('网关每批最多 120 秒摘要');
  const device = input.device_id;
  if (typeof device !== 'string' || raw.some((r: any) => r.device_id !== device)) throw Error('网关设备编号不一致');
  if (!(await collectorAuthorized(env, req.headers.get('authorization') || '', device))) {
    return json({ error: '采集密钥无效或不属于此设备' }, 401);
  }
  const rows = validateRows(raw),
    signal = input.windows || [],
    profile = String(input.profile || '');
  const dedicated = profile === SIM_PROFILE;
  const virtual = dedicated || rows.some((row: ReadingRow) => simulatedSession(row.session_id));
  if (dedicated || input.data_source === 'simulator' || rows.some((row: ReadingRow) => row.session_id.startsWith(SIM_PREFIX))) {
    if (!dedicated || !simulatorDevice(device) || input.data_source !== 'simulator' ||
        !rows.every((row: ReadingRow) => row.session_id.startsWith(SIM_PREFIX) && row.quality === 'reference')) {
      throw Error('模拟器必须使用独立测试编号、模拟会话和参考读数');
    }
  } else if (virtual && !rows.every((row: ReadingRow) => simulatedSession(row.session_id))) {
    throw Error('请将实测和模拟会话分批发送');
  }
  if (!dedicated && !realSocketProfile(profile)) throw Error('网关需使用真实插座协议，不能把回环测试当作实测');
  if (
    signal.length > 120 ||
    signal.some(
      (w: any) =>
        !Array.isArray(w.values) ||
        w.values.length !== 12 ||
        w.values.some((x: any) => !Number.isFinite(x)) ||
        w.frames < 4 ||
        !Number.isFinite(Date.parse(w.time)) ||
        Date.parse(w.time) > now() + 60000,
    )
  ) {
    throw Error('特征窗口无效');
  }
  for (const w of signal) {
    features(w.voltagePreviewADC, w.currentPreviewADC);
    if (!rows.some((r: any) => Math.abs(r.timestamp - Date.parse(w.time)) < 1000)) throw Error('波形窗口必须对应本批功率记录');
  }

  const [old, isFloor] = await Promise.all([
    env.DB.prepare('SELECT payload FROM live_v2 WHERE device_id=?').bind(device).first<{ payload: string }>(),
    isFloorDevice(env, device),
  ]);
  const previous = old ? JSON.parse(old.payload) : null;
  if (!dedicated && previous?.profile === SIM_PROFILE) {
    return json({error:'该编号已经用于模拟器，请使用独立电表编号'},409);
  }
  if (dedicated && (isFloor || (previous && previous.profile !== SIM_PROFILE))) {
    return json({error:'编号已用于其他电表，请选择新的测试编号'},409);
  }
  if (dedicated && !previous && await env.DB.prepare('SELECT 1 FROM readings_v2 WHERE device_id=? LIMIT 1').bind(device).first()) {
    return json({error:'编号已有历史读数，请选择新的测试编号'},409);
  }
  const model = !virtual && !isFloor && profile ? await currentModel(env, profile) : null;
  let streak = previous?.profile === profile ? previous.streak || 0 : 0,
    candidate = previous?.candidate || '',
    voteHistory: string[] = previous?.profile === profile && Array.isArray(previous.voteHistory) ? previous.voteHistory : [],
    lastTime = previous?.signal?.time ? Date.parse(previous.signal.time) : 0,
    match: any = null;
  for (const w of [...signal].sort((a: any, b: any) => Date.parse(a.time) - Date.parse(b.time))) {
    const t = Date.parse(w.time);
    if (t <= lastTime) continue;
    if (t - lastTime > 5000) {
      streak = 0;
      voteHistory = [];
    }
    const result = model ? predict(model, w.values) : null;
    const voted = voteWindow(voteHistory, result, 5, 3);
    voteHistory = voted.history;
    if (result?.key) {
      streak = voted.votes;
      candidate = result.key;
      match = voted.match;
    } else {
      streak = voted.votes;
      candidate = voted.match?.key || '';
      match = voted.match ?? result;
    }
    const r = rows.find((r: any) => Math.abs(r.timestamp - t) < 1000);
    if (r && r.state_source !== 'manual' && match?.key) {
      r.appliance_id = match.applianceID || null;
      r.state = match.stateCode;
      r.state_source = 'learned';
    }
    lastTime = t;
  }
  const result = await importRows(
    env,
    rows.map((r: any) => ({
      ...r,
      energy: undefined,
      power_w: r.quality === 'calibrated' ? r.power : undefined,
      estimated_power_w: r.quality === 'reference' ? r.power : undefined,
      energy_kwh: r.quality === 'calibrated' ? r.energy : undefined,
      estimated_energy_kwh: r.quality === 'reference' ? r.energy : undefined,
    })),
  );
  const last = rows.at(-1);
  if (last && (!previous || last.timestamp >= previous.timestamp)) {
    const window = signal.at(-1) || null;
    await env.DB.prepare(
      'INSERT INTO live_v2(device_id,payload,received_at)VALUES(?,?,?) ON CONFLICT(device_id)DO UPDATE SET payload=excluded.payload,received_at=excluded.received_at',
    )
      .bind(
        device,
        JSON.stringify({
          ...last,
          data_source: virtual ? 'simulator' : readingSource({ ...last, source:raw.at(-1)?.source, profile }),
          signal: window,
          profile,
          match,
          streak,
          candidate,
          voteHistory,
          protocol: virtual ? 'simulator' : 'socket128',
          sample_rate_configured: input.sample_rate_configured || 6400,
        }),
        now(),
      )
      .run();
  }
  if (!virtual && signal.length > 0) {
    const jobs = (
      await env.DB.prepare("SELECT * FROM capture_jobs_v2 WHERE status='capturing' AND profile=? AND ends_at>=?")
        .bind(profile, now() - 30000)
        .all()
    ).results as any[];
    for (const job of jobs) {
      const windows = signal.filter((w: any) => Date.parse(w.time) > job.started_at && Date.parse(w.time) <= job.ends_at);
      if (windows.length) {
        await env.DB.batch(
          windows.map((w: any) =>
            env.DB.prepare('INSERT INTO capture_windows_v2(job_id,timestamp,payload)VALUES(?,?,?)ON CONFLICT(job_id,timestamp)DO NOTHING').bind(
              job.id,
              Date.parse(w.time),
              JSON.stringify(w),
            ),
          ),
        );
      }
    }
  }
  clearPublicPilotCache(env.DB);
  return json(result);
}

async function learning(env: Env) {
  const devices = await live(env),
    captures = await captureList(env),
    profile = devices[0]?.profile || captures.find((c) => !c.excluded)?.profile || '',
    jobs = (await env.DB.prepare("SELECT * FROM capture_jobs_v2 WHERE status='capturing' ORDER BY started_at DESC").all()).results as any[];
  for (const job of jobs) {
    if (now() < job.ends_at + 12000) continue;
    const windows = (
      await env.DB.prepare('SELECT payload FROM capture_windows_v2 WHERE job_id=? ORDER BY timestamp').bind(job.id).all<{ payload: string }>()
    ).results.map((x) => JSON.parse(x.payload));
    try {
      const appliance = await env.DB.prepare('SELECT * FROM appliances_v2 WHERE id=?').bind(job.appliance_id).first<any>();
      const capture = {
        id: job.id,
        label: { applianceID: appliance.id, applianceName: appliance.name, state: job.state },
        profile: job.profile,
        source: 'device_user_label',
        featureVersion: FEATURE_VERSION,
        startedAt: new Date(job.started_at).toISOString(),
        endedAt: new Date(job.ends_at).toISOString(),
        windows,
      };
      validateCapture(capture);
      await env.DB.batch([
        env.DB.prepare('INSERT INTO captures_v2(id,profile,payload,created_at)VALUES(?,?,?,?)ON CONFLICT(id)DO NOTHING').bind(
          capture.id,
          job.profile,
          JSON.stringify(capture),
          now(),
        ),
        env.DB.prepare("UPDATE capture_jobs_v2 SET status='saved' WHERE id=?").bind(job.id),
      ]);
      captures.unshift(capture);
      clearModelCache(env.DB);
    } catch {
      await env.DB.prepare("UPDATE capture_jobs_v2 SET status='incomplete' WHERE id=?").bind(job.id).run();
    }
  }
  const current = (await env.DB.prepare('SELECT * FROM capture_jobs_v2 ORDER BY started_at DESC LIMIT 1').first()) as any;
  const model = profile ? await currentModel(env, profile) : null;
  return json({ appliances: await catalog(env), captures, model, job: current, live: devices[0] || null, profile });
}

export default {
  async fetch(req: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
    const u = new URL(req.url),
      path = u.pathname;
    const redirect = publicAddressRedirect(req);
    if (redirect) return redirect;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      if (path === '/api/health') return json({ ok: true, version: '2.4.0', storage: 'Cloudflare D1', privateData: true });
      if (req.method !== 'GET' && !['/api/ingest', '/api/pilot/sync'].includes(path) && req.headers.get('origin') !== u.origin) {
        return json({ error: '请求来源无效' }, 403);
      }
      if (path.startsWith('/api/auth/')) {
        const result = await authRoute(req, env, path, () => body(req));
        return result ?? json({ error: '登录入口不存在' }, 404);
      }
      if (path === '/api/collector/connect' && req.method === 'POST') {
        const result = await connectCollector(env, req.headers.get('authorization') || '', await body(req));
        return result ? json(result) : json({ error: '需要重新绑定此设备' }, 401);
      }
      if (path === '/api/collector/redeem' && req.method === 'POST') {
        const result = await redeemCollector(env, await body(req));
        if (result) clearFloorCache(env.DB);
        return result ? json(result) : json({ error: '接入链接已过期或已使用，请在网站重新点击接入' }, 401);
      }
      if (path === '/api/ingest' && req.method === 'POST') return await ingest(req, env);
      if (path === '/api/pilot/sync' && req.method === 'POST') {
        const input = await body(req),
          device = collectorDevice(input.device_id);
        if (!(await collectorAuthorized(env, req.headers.get('authorization') || '', device))) {
          return json({ error: '采集密钥无效或不属于此设备' }, 401);
        }
        if (input.data_source === 'simulator') {
          if (!simulatorDevice(device)) return json({error:'模拟器仅可同步独立测试设备'},400);
          const liveRow = await env.DB.prepare('SELECT payload FROM live_v2 WHERE device_id=?').bind(device).first<{payload:string}>();
          if (!liveRow || JSON.parse(liveRow.payload).profile !== SIM_PROFILE) return json({error:'请先上传对应的模拟读数'},409);
        }
        const res = await syncPilot(env.DB, device, input);
        clearPublicPilotCache(env.DB);
        return json(res);
      }
      if (path === '/api/pilot' && req.method === 'GET') {
        const viewer = await sessionInfo(req, env);
        const role = viewer.role ?? 'public';
        if (role === 'public') {
          const isLive = u.searchParams.get('live') === '1';
          const reqDate = u.searchParams.get('date');
          const isPast = Boolean(reqDate && reqDate < dayKey(now()));
          const sMaxAge = isLive ? 10 : isPast ? 600 : 30;
          const maxAge = isLive ? 5 : isPast ? 300 : 15;
          const cacheHeaders = { 'Cache-Control': `public, max-age=${maxAge}, s-maxage=${sMaxAge}` };

          const key = u.search || '';
          const t = now();
          let dbMap = publicPilotCache.get(env.DB);
          const hit = dbMap?.get(key);
          if (hit && hit.expires > t) {
            return json(hit.data, 200, cacheHeaders);
          }
          if (hit) dbMap?.delete(key);

          const data = await readPilot(env.DB, u.searchParams, { role: 'public', email: null });
          const ttl = isLive ? 10_000 : isPast ? 300_000 : 30_000;
          if (!dbMap) {
            dbMap = new Map();
            publicPilotCache.set(env.DB, dbMap);
          }
          setBounded(dbMap, key, { expires: t + ttl, data }, PUBLIC_PILOT_MAX);
          return json(data, 200, cacheHeaders);
        }
        return json(await readPilot(env.DB, u.searchParams, { role, email: viewer.email }));
      }
      const session = await sessionInfo(req, env);
      if (!session.authenticated) return json({ error: '请先登录以访问真实数据' }, 401);
      const isOwner = session.role === 'owner';
      if (path === '/api/pilot/impact' && req.method==='GET') {
        return json(await washerImpact(env.DB,Number(u.searchParams.get('days')??'7'),await config(env)));
      }
      if (path === '/api/pilot/binding' && ['PUT', 'DELETE'].includes(req.method)) {
        if (!isOwner) return json({ error: '仅主管理员可修改洗衣机绑定' }, 403);
        const input = await body(req);
        const res = req.method === 'PUT' ? await bindPilot(env.DB, input) : await unbindPilot(env.DB, input.device_id);
        clearPublicPilotCache(env.DB);
        return json(res);
      }
      if (path === '/api/pilot/alerts' || path === '/api/pilot/alerts/test') {
        if (!isOwner) return json({ error: '仅主管理员可管理掉线提醒' }, 403);
        if (path.endsWith('/test') && req.method === 'POST') return json(await testAlertWebhook(env.DB, await body(req)));
        if (path === '/api/pilot/alerts' && req.method === 'GET') return json(publicAlertConfig(await readAlertConfig(env.DB)));
        if (path === '/api/pilot/alerts' && req.method === 'PUT') return json(publicAlertConfig(await saveAlertConfig(env.DB, await body(req))));
      }
      if (path === '/api/pilot/members') {
        if (!isOwner) return json({ error: '仅主管理员可管理协作成员' }, 403);
        if (req.method === 'GET') return json({ editors: await readEditors(env.DB) });
        if (req.method === 'PUT') return json({ editors: await saveEditors(env.DB, (await body(req)).editors) });
      }
      if (path === '/api/pilot/cycle' && req.method === 'POST') {
        const res = await editCycle(env.DB, await body(req), session.email);
        clearPublicPilotCache(env.DB);
        return json(res);
      }
      if (path === '/api/collector/bind' && req.method === 'POST') {
        if (!isOwner) return json({ error: '仅主管理员可生成采集密钥' }, 403);
        const res = await bindCollector(env, await body(req));
        clearFloorCache(env.DB);
        return json(res);
      }
      if (path === '/api/collector/keys' && req.method === 'GET') {
        if (!isOwner) return json({ error: '仅主管理员可查看采集密钥' }, 403);
        return json(await listCollectorKeys(env));
      }
      if (path === '/api/collector/keys' && req.method === 'DELETE') {
        if (!isOwner) return json({ error: '仅主管理员可吊销采集密钥' }, 403);
        return json(await revokeCollectorKey(env, await body(req)));
      }
      if (path === '/api/collector/devices' && ['POST', 'DELETE'].includes(req.method)) {
        if (!isOwner) return json({ error: '仅主管理员可管理设备台账' }, 403);
        const input = await body(req);
        const res = req.method === 'POST' ? await saveCollectorDevice(env, input) : await deleteCollectorDevice(env, input);
        clearFloorCache(env.DB);
        clearPublicPilotCache(env.DB);
        clearAnalyticsCache(env.DB);
        return json(res);
      }
      if (path === '/api/collector/pairing' && req.method === 'POST') {
        if (!isOwner) return json({ error: '仅主管理员可创建配对链接' }, 403);
        return json(await pairingCode(env, await body(req)));
      }
      if (path.startsWith('/api/campus')) {
        if (path === '/api/campus/effects' && req.method === 'GET') {
          const effKey = u.search || '';
          const t = now();
          let dbMap = effectsCache.get(env.DB);
          const hit = dbMap?.get(effKey);
          if (hit && hit.expires > t) return json(hit.payload);
          if (hit) dbMap?.delete(effKey);

          const payload = await campusRoute(req, env, () => body(req), cte, await config(env));
          if (!dbMap) {
            dbMap = new Map();
            effectsCache.set(env.DB, dbMap);
          }
          setBounded(dbMap, effKey, { expires: t + ANALYTICS_TTL, payload }, ANALYTICS_MAX);
          return json(payload);
        }
        const res = await campusRoute(req, env, () => body(req), cte, await config(env));
        if (req.method !== 'GET') {
          clearFloorCache(env.DB);
          clearAnalyticsCache(env.DB);
          clearEffectsCache(env.DB);
        }
        return json(res);
      }
      if (path === '/api/config') {
        if (req.method === 'GET') return json(await config(env));
        if (req.method === 'PUT') {
          if (!isOwner) return json({ error: '仅主管理员可修改统计参数' }, 403);
          const c = validateConfig(await body(req));
          await setting(env, 'config', c);
          clearConfigCache(env.DB);
          clearAnalyticsCache(env.DB);
          clearEffectsCache(env.DB);
          return json(c);
        }
      }
      if (path === '/api/analytics' && req.method === 'GET') return await analytics(req, env);
      if (path === '/api/live' && req.method === 'GET') {
        const devices = await live(env, u.searchParams),
          device = u.searchParams.get('device') || devices[0]?.device_id || 'meter-01';
        return json({
          devices,
          recent: (
            await env.DB.prepare(
              'SELECT device_id,timestamp,power AS power_w,session_id,quality FROM readings_v2 WHERE device_id=? ORDER BY timestamp DESC LIMIT 180',
            )
              .bind(device)
              .all()
          ).results
            .reverse()
            .filter((r: any) => r.session_id === devices.find((d) => d.device_id === device)?.session_id)
            .map((r: any) => ({ ...r, timestamp: new Date(r.timestamp).toISOString() })),
        });
      }
      if (path === '/api/appliances') {
        if (req.method === 'GET') return json(await catalog(env));
        if (req.method === 'POST') {
          const b = await body(req);
          if (
            typeof b.name !== 'string' ||
            !b.name.trim() ||
            b.name.length > 32 ||
            !Number.isFinite(b.rated_power) ||
            b.rated_power < 0 ||
            b.rated_power > 100000
          ) {
            throw Error('电器名称或铭牌功率无效');
          }
          const a = { id: crypto.randomUUID(), name: b.name.trim(), rated_power: b.rated_power, created_at: new Date().toISOString() };
          await env.DB.prepare('INSERT INTO appliances_v2(id,name,rated_power,created_at)VALUES(?,?,?,?)')
            .bind(a.id, a.name, a.rated_power, a.created_at)
            .run();
          clearCatalogCache(env.DB);
          clearAnalyticsCache(env.DB);
          return json(a);
        }
      }
      if (path === '/api/import' && req.method === 'POST') {
        const res = await importRows(env, (await body(req)).readings);
        clearAnalyticsCache(env.DB);
        clearEffectsCache(env.DB);
        return json(res);
      }
      if (path === '/api/export' && req.method === 'GET') {
        const { start, end } = dateRange(u.searchParams.get('from') || '', u.searchParams.get('to') || ''),
          rows = (
            await env.DB.prepare(`SELECT * FROM readings_v2 r WHERE timestamp>=? AND timestamp<? AND (${scopeSQL(u.searchParams, 'r')}) ORDER BY timestamp LIMIT 100001`)
              .bind(start, end)
              .all()
          ).results;
        if (rows.length > 100000) throw Error('导出最多 10 万行，请缩小日期范围');
        return new Response(toCSV(rows), {
          headers: {
            'Content-Type': 'text/csv;charset=utf-8',
            'Content-Disposition': 'attachment; filename="green-meter-records.csv"',
            'Cache-Control': 'no-store',
          },
        });
      }
      if (path === '/api/key') {
        if (!isOwner) return json({ error: '仅主管理员可管理通用密钥' }, 403);
        if (req.method === 'GET') return json({ configured: !!(await env.DB.prepare("SELECT id FROM settings_v2 WHERE id='ingest_key_hash'").first()) });
        if (req.method === 'POST') {
          const key = 'gml_' + crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
          await setting(env, 'ingest_key_hash', await sha(key));
          clearCollectorAuthCache(env.DB);
          return json({ key });
        }
      }
      if (path === '/api/learning' && req.method === 'GET') return await learning(env);
      if (path === '/api/learning/start' && req.method === 'POST') {
        const b = await body(req),
          devices = await live(env),
          d = devices.find((x) => x.device_id === (b.device_id || 'meter-01')),
          a = await env.DB.prepare('SELECT id FROM appliances_v2 WHERE id=?').bind(b.appliance_id).first();
        if (await env.DB.prepare("SELECT id FROM devices_v21 WHERE id=? AND kind='floor'").bind(b.device_id || 'meter-01').first()) {
          throw Error('楼层总表包含混合负载，请使用单电器插座采集学习样本');
        }
        if (!a || !['off', 'standby', 'running'].includes(b.state)) throw Error('请先新增电器并选择实际状态');
        if (d?.data_source === 'simulator') throw Error('虚拟电表数据不能用于实测训练');
        if (!d?.signal || now() - Date.parse(d.signal.time) > 30000 || !realSocketProfile(d.profile)) {
          throw Error('尚未接收到实时插座波形；请连接本机采集程序后再试');
        }
        if (await env.DB.prepare("SELECT id FROM capture_jobs_v2 WHERE status='capturing' AND ends_at>? LIMIT 1").bind(now() - 12000).first()) {
          throw Error('已有一段正在采集，请等待或取消');
        }
        const job = { id: crypto.randomUUID(), started_at: now(), ends_at: now() + 20500, profile: d.profile };
        await env.DB.prepare('INSERT INTO capture_jobs_v2(id,appliance_id,state,started_at,ends_at,profile)VALUES(?,?,?,?,?,?)')
          .bind(job.id, b.appliance_id, b.state, job.started_at, job.ends_at, job.profile)
          .run();
        return json(job);
      }
      if (path === '/api/learning/cancel' && req.method === 'POST') {
        await env.DB.prepare("UPDATE capture_jobs_v2 SET status='cancelled' WHERE status='capturing'").run();
        return json({ ok: true });
      }
      if (path === '/api/learning/import' && req.method === 'POST') {
        const b = await body(req);
        if (!Array.isArray(b.captures) || !b.captures.length || b.captures.length > 100) throw Error('每次导入 1–100 段 Mac 学习样本');
        const captures = b.captures.map(validateCapture);
        for (const c of captures) {
          await env.DB.batch([
            env.DB.prepare('INSERT INTO appliances_v2(id,name,rated_power,created_at)VALUES(?,?,0,?)ON CONFLICT(id)DO NOTHING').bind(
              c.label.applianceID,
              c.label.applianceName,
              new Date().toISOString(),
            ),
            env.DB.prepare('INSERT INTO captures_v2(id,profile,payload,created_at)VALUES(?,?,?,?)ON CONFLICT(id)DO NOTHING').bind(
              c.id,
              c.profile,
              JSON.stringify(c),
              Date.parse(c.endedAt),
            ),
          ]);
        }
        clearCatalogCache(env.DB);
        clearModelCache(env.DB);
        return json({ imported: captures.length, modelsRebuilt: false });
      }
      if (path === '/api/learning/review' && req.method === 'POST') {
        const b = await body(req);
        if (typeof b.id !== 'string' || typeof b.excluded !== 'boolean') throw Error('无效复核请求');
        await env.DB.prepare('UPDATE captures_v2 SET excluded=? WHERE id=?').bind(b.excluded ? 1 : 0, b.id).run();
        clearModelCache(env.DB);
        return json({ ok: true });
      }
      if (path === '/api/learning/train' && req.method === 'POST') {
        const b = await body(req),
          captures = await captureList(env),
          profile = String(b.profile || '');
        const m = train(captures, profile);
        await env.DB.prepare('INSERT INTO models_v2(id,profile,payload,created_at)VALUES(?,?,?,?)').bind(m.id, profile, JSON.stringify(m), now()).run();
        clearModelCache(env.DB);
        return json(m);
      }
      if (path === '/api/learning/export' && req.method === 'GET') {
        return json({ feature_version: FEATURE_VERSION, captures: await captureList(env), notes: '人工标注的独立采集段；不包含网关密钥，不代表计量标定' });
      }
      return json({ error: '接口不存在' }, 404);
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : '处理失败，请稍后重试' }, 400);
    }
  },
  async scheduled(_controller: ScheduledController, env: Env) {
    await checkOfflineAlerts(env.DB);
  },
};
