import { washerFloor } from '../lib/washer-status.mjs';
import { readingSource, simulatedSession } from '../lib/meter-source.mjs';
import { dateRange, dayKey, DAY } from '../lib/energy-v2.mjs';
import { estimateWashEta, segmentWashPhases } from '../lib/wash-phase.mjs';
import {
  bindPilot,
  collectorDevice,
  readBindings,
  registerPilotCacheInvalidator,
  unbindPilot,
  type PilotBinding,
} from './collector';

export { bindPilot, readBindings, unbindPilot, type PilotBinding };

const MAX_GAP = 60_000;
const MIN_TIME = 1577808000000;
const states = ['off', 'standby', 'running', 'unknown'];
const connections = ['not_connected', 'receiving', 'offline', 'quality_hold', 'collection_paused'];
const programs = ['quick', 'standard', 'other'];
const phases = ['wash', 'rinse', 'spin', 'other'];
const endings = {
  cycle_started: 'active',
  cycle_suspected_finished: 'suspected_finished',
  cycle_interrupted: 'interrupted',
} as const;

export type PilotViewer = { role: 'public' | 'editor' | 'owner'; email: string | null };
export type PilotDeviceSummary = {
  device_id: string;
  name: string;
  bound_at: number;
  gateway_online: boolean | null;
  collecting: boolean;
  offline: boolean;
  state: string;
  data_source: string;
  state_source: string;
  state_at: number | null;
  power: number | null;
  quality: string | null;
  active_cycle_started_at: number | null;
  floor_number: number | null;
  floor_override: number | null;
  location: string;
  last_finished_at: number | null;
  reading_at: number | null;
  supply_off: boolean;
  phase: string | null;
  eta: ReturnType<typeof estimateWashEta>;
};
type Cycle = {
  id: string; started_at: number; ended_at: number | null; event_at: number;
  outcome: string; source: string; program: string | null; updated_by?: string | null;
};
type Status = {
  connection: string; state: string; state_at: number | null;
  collected_at: number | null; uploaded_at: number | null;
  pending: number; mode: string; relay: string; reported_at: number; received_at: number;
};

const PILOT_CACHE_TODAY_TTL = 30_000;
const PILOT_CACHE_PAST_TTL = 300_000;
const PILOT_CACHE_MAX = 64;
type PilotCacheEntry = { expires: number; stats: any; chart: any; list: any[]; cycle: any };
const pilotCache = new Map<string, PilotCacheEntry>();
const dbIds = new WeakMap<D1Database, number>();
let nextDbId = 1;

function dbKey(db: D1Database): number {
  let id = dbIds.get(db);
  if (!id) {
    id = nextDbId++;
    dbIds.set(db, id);
  }
  return id;
}

export function clearPilotCache(device?: string, db?: D1Database) {
  if (!device && !db) {
    boardCache = new WeakMap();
    pilotCache.clear();
    return;
  }
  if (db) {
    if (device) boardCache.get(db)?.delete(device);
    else boardCache.delete(db);
  }
  const dbPrefix = db ? `${dbKey(db)}|` : '';
  for (const key of pilotCache.keys()) {
    if (db && !key.startsWith(dbPrefix)) continue;
    if (device) {
      const firstSep = key.indexOf('|');
      const rest = firstSep >= 0 ? key.slice(firstSep + 1) : key;
      if (!rest.startsWith(`${device}|`)) continue;
    }
    pilotCache.delete(key);
  }
}

registerPilotCacheInvalidator(clearPilotCache);

function validateTime(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < MIN_TIME || value > max) {
    throw Error('时间无效，请核对树莓派时钟或输入时间');
  }
  return value;
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw Error('洗程编号无效');
  return value;
}

export function resolvePilotState(
  collecting: boolean,
  diagnostic: Status | null,
  live: { timestamp?: number; power?: number; state?: string } | null,
): { state: string; state_source: string; state_at: number | null } {
  if (!collecting) return { state: 'unknown', state_source: 'unknown', state_at: null };
  if (diagnostic?.state && diagnostic.state !== 'unknown') {
    return { state: diagnostic.state, state_source: 'gateway_rule', state_at: diagnostic.state_at ?? null };
  }
  if (live?.state && ['off', 'standby', 'running'].includes(live.state)) {
    return { state: live.state, state_source: 'live_rule', state_at: live.timestamp ?? null };
  }
  if (typeof live?.power === 'number' && Number.isFinite(live.power)) {
    const inferred = live.power <= 1.0 ? 'off' : live.power <= 15.0 ? 'standby' : 'running';
    return { state: inferred, state_source: 'power_fallback', state_at: live.timestamp ?? null };
  }
  return { state: 'unknown', state_source: 'unknown', state_at: null };
}

export async function syncPilot(db: D1Database, device: string, data: any) {
  const now = Date.now();
  const reported = validateTime(data.reported_at_ms, now + MAX_GAP);
  const snapshot = data.status;
  const events = data.events;
  if (!snapshot || !connections.includes(snapshot.connection) || !states.includes(snapshot.state) ||
      !Number.isSafeInteger(snapshot.pending) || snapshot.pending < 0 ||
      !Array.isArray(events) || events.length > 30) throw Error('网关状态格式无效');
  const optionalTime = (value: unknown) => value == null ? null : validateTime(value, reported);
  const status = {
    connection: snapshot.connection,
    state: snapshot.connection === 'receiving' ? snapshot.state : 'unknown',
    state_at: optionalTime(snapshot.state_at_ms),
    collected_at: optionalTime(snapshot.collected_at_ms),
    uploaded_at: optionalTime(snapshot.uploaded_at_ms),
    pending: snapshot.pending,
    mode: data.data_source === 'simulator' ? 'simulator' : ['pi-hotspot', 'socket-wifi'].includes(snapshot.mode) ? snapshot.mode : 'unknown',
    relay: data.data_source !== 'simulator' && ['on', 'off'].includes(snapshot.relay) ? snapshot.relay : 'unknown',
  };
  const statements = events.map((event: any) => {
    if (!event || !Object.hasOwn(endings, event.event_type)) throw Error('洗程事件无效');
    const outcome = endings[event.event_type as keyof typeof endings];
    const occurred = validateTime(event.occurred_at_ms, reported);
    const started = validateTime(event.started_at_ms, occurred);
    const ended = outcome === 'active' ? null : validateTime(event.ended_at_ms ?? occurred, occurred);
    if (ended !== null && ended < started) throw Error('洗程结束早于开始');
    // Queued events can arrive out of order. Existing manual labels are independent of gateway events.
    return db.prepare(`
      INSERT INTO pilot_wash_cycles(device_id,id,started_at,ended_at,outcome,event_at,source)
      VALUES(?,?,?,?,?,?,'rule')
      ON CONFLICT(device_id,id) DO UPDATE SET ended_at=excluded.ended_at,
        outcome=excluded.outcome,event_at=excluded.event_at
      WHERE pilot_wash_cycles.source='rule' AND
        (excluded.event_at>pilot_wash_cycles.event_at OR (pilot_wash_cycles.outcome='active' AND excluded.event_at=pilot_wash_cycles.event_at AND excluded.outcome!='active'))
    `).bind(device, identifier(event.cycle_id), started, ended, outcome, occurred);
  });
  statements.push(db.prepare(`
    INSERT INTO pilot_gateway_status(device_id,reported_at,received_at,payload) VALUES(?,?,?,?)
    ON CONFLICT(device_id) DO UPDATE SET reported_at=excluded.reported_at,
      received_at=excluded.received_at,payload=excluded.payload
    WHERE excluded.reported_at>pilot_gateway_status.reported_at
  `).bind(device, reported, now, JSON.stringify(status)));
  await db.batch(statements);
  if (events.length > 0) clearPilotCache(device, db);
  return { accepted: events.length };
}

type ReadingRow = {
  timestamp: number;
  power: number;
  quality: string;
  energy: number | null;
  session_id: string;
};

function isContinuous(prev: ReadingRow | null, curr: ReadingRow): boolean {
  return Boolean(
    prev &&
    curr.timestamp > prev.timestamp &&
    curr.timestamp - prev.timestamp <= MAX_GAP &&
    curr.quality === prev.quality &&
    curr.session_id === prev.session_id &&
    (curr.energy === null || prev.energy === null || curr.energy >= prev.energy),
  );
}

async function fetchReadings(db: D1Database, device: string, from: number, to: number): Promise<ReadingRow[]> {
  if (to < from) return [];
  const res = await db.prepare(
    'SELECT timestamp,power,quality,energy,session_id FROM readings_v2 WHERE device_id=? AND timestamp>=? AND timestamp<=? ORDER BY timestamp',
  ).bind(device, from, to).all<ReadingRow>();
  return res.results;
}

function computeEnergy(rows: ReadingRow[], start: number, end: number) {
  if (end <= start) return { kwh: null, covered_seconds: 0, missing_seconds: 0, estimated: false, reference: false };
  let kwh = 0;
  let virtual = false;
  let other = false;
  let covered = 0;
  let estimated = false;
  let reference = false;
  let prev: ReadingRow | null = null;
  for (const curr of rows) {
    const continuous = isContinuous(prev, curr) && curr.timestamp > start && prev!.timestamp < end;
    if (continuous || (curr.timestamp >= start && curr.timestamp < end)) {
      if (simulatedSession(curr.session_id)) virtual = true;
      else other = true;
    }
    if (continuous) {
      const duration = Math.min(curr.timestamp, end) - Math.max(prev!.timestamp, start);
      if (duration > 0) {
        const hasEnergy = curr.energy !== null && prev!.energy !== null;
        const rate = hasEnergy
          ? (curr.energy! - prev!.energy!) / (curr.timestamp - prev!.timestamp)
          : (curr.power + prev!.power) / 7_200_000_000;
        kwh += duration * rate;
        covered += duration;
        if (curr.quality === 'reference' || !hasEnergy) estimated = true;
        if (curr.quality === 'reference') reference = true;
      }
    }
    prev = curr;
  }
  return {
    kwh: covered > 0 ? kwh : null,
    simulation: virtual ? (other ? 'mixed' : 'only') : 'none',
    covered_seconds: covered / 1000,
    missing_seconds: Math.max(0, end - start - covered) / 1000,
    estimated,
    reference,
  };
}

function computeSeries(rows: ReadingRow[], start: number, end: number, step: number) {
  type Bucket = { first: number; last: number; sum: number; count: number; quality: string; segment: number; simulated: boolean };
  const buckets = new Map<string, Bucket>();
  let segment = 0;
  let prev: ReadingRow | null = null;
  for (const curr of rows) {
    if (curr.timestamp < start || curr.timestamp > end) continue;
    if (!isContinuous(prev, curr)) segment += 1;
    prev = curr;
    const bucket = Math.trunc((curr.timestamp - start) / step);
    const key = `${bucket}:${segment}:${curr.quality}`;
    const existing = buckets.get(key);
    if (existing) {
      if (curr.timestamp < existing.first) existing.first = curr.timestamp;
      if (curr.timestamp > existing.last) existing.last = curr.timestamp;
      existing.sum += curr.power;
      existing.count += 1;
    } else {
      buckets.set(key, { first: curr.timestamp, last: curr.timestamp, sum: curr.power, count: 1, quality: curr.quality, segment, simulated: simulatedSession(curr.session_id) });
    }
  }
  const ordered = [...buckets.values()].sort((a, b) => a.first - b.first);
  const points = ordered.slice(0, 1600).map(b => ({
    first: b.first,
    last: b.last,
    power: Math.round((b.sum / b.count) * 100) / 100,
    quality: b.quality,
    simulated: b.simulated,
    segment: b.segment,
  }));
  return { points, truncated: ordered.length > 1600 };
}

// Keep the public board independent of the day chart. Only running machines
// need a short power window and recent cycle durations, independent of viewers.
type BoardData = { key:string; expires:number; phase:string|null; history:Cycle[] };
let boardCache = new WeakMap<D1Database,Map<string,BoardData>>();

async function addProgress(db:D1Database, d:PilotDeviceSummary, key:string|null, now:number) {
  const start=d.active_cycle_started_at;
  if (!key || !d.collecting || d.supply_off || start==null || d.state!=='running' ||
      start>now || now-start>4*3600_000 || !d.reading_at) return;
  let cache=boardCache.get(db);
  if(!cache){cache=new Map();boardCache.set(db,cache);}
  let item=cache.get(d.device_id);
  if(!item || item.key!==key || item.expires<=now) {
    const [cycles, power]=await Promise.all([
      db.prepare('SELECT id,started_at,ended_at,outcome,program FROM pilot_wash_cycles WHERE device_id=? ORDER BY started_at DESC LIMIT 24')
        .bind(d.device_id).all<Cycle>(),
      db.prepare('SELECT timestamp,power,session_id FROM readings_v2 WHERE device_id=? AND timestamp>=? AND timestamp<=? ORDER BY timestamp DESC LIMIT 96')
        .bind(d.device_id,Math.max(start,d.reading_at-120000),d.reading_at)
        .all<{timestamp:number;power:number;session_id:string}>()
    ]);
    // Do not join separate sampling sessions or infer a spin from an old burst.
    const points=power.results;
    const cut=points.findIndex((r,i)=>i>0 && (r.session_id!==points[0].session_id || points[i-1].timestamp-r.timestamp>MAX_GAP));
    const series=points.slice(0,cut<0?points.length:cut);
    const stage=segmentWashPhases(series).phases.at(-1);
    const phase=stage && stage.duration_s>=30 && d.reading_at-stage.end<30000 ? stage.phase : null;
    item={key,expires:now+45_000,phase,history:cycles.results};
    if(cache.size>=32)cache.delete(cache.keys().next().value!);
    cache.set(d.device_id,item);
  }
  const cycle=item.history[0];
  if(!cycle || cycle.started_at!==start || cycle.outcome!=='active')return;
  d.phase=item.phase;
  // A mid-cycle spin can precede rinsing. Prefer strong contrary history.
  const history=estimateWashEta(cycle,item.history,null,now);
  const spin=item.phase==='spin' && history?.status==='ready' &&
    history.max_minutes!=null && history.max_minutes<=8;
  d.eta=spin ? estimateWashEta(cycle,item.history,{current_phase:'spin',spin_count:1},now) : history;
}

export async function readPilot(db: D1Database, query: URLSearchParams, viewer: PilotViewer = { role: 'public', email: null }) {
  const now = Date.now();
  const date = query.get('date') || dayKey(now);
  const {start,end} = dateRange(date,date);
  const bindings = await readBindings(db);
  if (!bindings.length) return { binding: null, devices: [], date, now, viewer };
  const requestedDevice = query.get('device');
  const binding = requestedDevice === null ? bindings[0] : bindings.find(item => item.device_id === requestedDevice);
  const rows = (await db.prepare(`
    SELECT ids.value AS device_id, r.reported_at, r.received_at AS reported_received, r.payload AS report,
      l.received_at AS live_received, l.payload AS live,
      c.id||':'||c.event_at AS cycle_update,
      CASE WHEN c.outcome='active' THEN c.started_at END AS active_cycle_started_at,
      CASE WHEN c.outcome IN ('complete','suspected_finished') THEN c.ended_at END AS last_finished_at,
      (SELECT f.number FROM placements_v21 p JOIN floors_v21 f ON p.floor_id=f.id
        WHERE p.device_id=ids.value AND p.valid_from<=?1 AND (p.valid_to IS NULL OR p.valid_to>?1)
        ORDER BY p.valid_from DESC LIMIT 1) AS registered_floor
    FROM json_each(?2) AS ids
    LEFT JOIN pilot_wash_cycles c ON c.rowid=(SELECT rowid FROM pilot_wash_cycles
      WHERE device_id=ids.value ORDER BY started_at DESC LIMIT 1)
    LEFT JOIN pilot_gateway_status r ON r.device_id=ids.value
    LEFT JOIN live_v2 l ON l.device_id=ids.value
  `).bind(now,JSON.stringify(bindings.map(item => item.device_id))).all<{
    device_id: string; reported_at: number | null; reported_received: number | null; report: string | null;
    last_finished_at: number | null; registered_floor: number|null;
    live_received: number | null; live: string | null; cycle_update: string | null; active_cycle_started_at: number | null;
  }>()).results;
  const byDevice = new Map(rows.map(row => [row.device_id, row]));
  const snapshots = bindings.map(item => {
    const row = byDevice.get(item.device_id);
    const live = row?.live ? JSON.parse(row.live) : null;
    const diagnostic: Status | null = row?.report
      ? {...JSON.parse(row.report), reported_at: row.reported_at, received_at: row.reported_received} : null;
    const gateway_online = diagnostic ? now-diagnostic.reported_at<MAX_GAP && now-diagnostic.received_at<MAX_GAP : null;
    const collecting = Boolean(live && now-live.timestamp<MAX_GAP && now-(row?.live_received ?? 0)<MAX_GAP &&
      (!diagnostic || (gateway_online && diagnostic.connection==='receiving' && diagnostic.collected_at && now-diagnostic.collected_at<MAX_GAP)));
    const summary: PilotDeviceSummary = {
      ...item, data_source: readingSource(live), gateway_online, collecting, ...resolvePilotState(collecting, diagnostic, live),
      offline: gateway_online===false || diagnostic?.connection==='offline' ||
        (!diagnostic && Boolean(row?.live_received) && !collecting),
      power: collecting ? live.power ?? null : null, quality: collecting ? live.quality ?? null : null,
      active_cycle_started_at: row?.active_cycle_started_at ?? null,
      last_finished_at:row?.last_finished_at ?? null, reading_at:live?.timestamp ?? null,
      floor_number:washerFloor(item,row?.registered_floor), floor_override:item.floor_number ?? null,
      location:item.location ?? '', supply_off:Boolean(gateway_online && diagnostic?.relay==='off'),
      phase:null, eta:null,
    };
    return { summary, live, diagnostic, row };
  });
  if (query.get('live')==='1') {
    await Promise.all(snapshots.map(({summary,row}) => addProgress(db,summary,row?.cycle_update ?? null,now)));
  }
  const devices = snapshots.map(item => item.summary);
  if (!binding) return { binding: null, devices, date, now, viewer };
  const device = binding.device_id;
  const since = query.get('cycle');
  const {summary: selected, live, diagnostic, row} = snapshots.find(item => item.summary.device_id===device)!;
  const isManager = viewer.role !== 'public';
  const summary = {
    ...selected, binding, devices, date, now, viewer,
    last_cycle_update: row?.cycle_update ?? null,
    live: live ? {data_source:selected.data_source, timestamp:live.timestamp, power:live.power, quality:live.quality, session_id:live.session_id} : null,
    relay: selected.gateway_online && selected.data_source !== 'simulator' ? diagnostic?.relay ?? 'unknown' : 'unknown',
    ...(isManager ? { diagnostic, last_cloud_reading_at: row?.live_received ?? null } : {}),
  };
  if(query.get('live')==='1') return summary;
  if(since) identifier(since);
  const cacheKey = `${dbKey(db)}|${device}|${date}|${since || ''}|${row?.cycle_update || ''}|${isManager ? 'mgr' : 'pub'}`;
  const cached = pilotCache.get(cacheKey);
  if (cached && cached.expires > now) {
    return {...summary, stats: cached.stats, chart: cached.chart, list: cached.list, cycle: cached.cycle};
  }
  if (cached) pilotCache.delete(cacheKey);
  const dayEnd = Math.min(end, now);
  const dayFrom = start - MAX_GAP;
  const dayTo = dayEnd + MAX_GAP;
  const [dayRows, recent, requested] = await Promise.all([
    dayEnd > start ? fetchReadings(db, device, dayFrom, dayTo) : Promise.resolve([]),
    db.prepare('SELECT * FROM pilot_wash_cycles WHERE device_id=? ORDER BY started_at DESC LIMIT 24')
      .bind(device).all<Cycle>(),
    since ? db.prepare('SELECT * FROM pilot_wash_cycles WHERE device_id=? AND id=?').bind(device, identifier(since)).first<Cycle>() : null,
  ]);
  const stats = computeEnergy(dayRows, start, dayEnd);
  const chart = computeSeries(dayRows, start, Math.min(end - 1, now), 300_000);
  const cycle = requested ?? recent.results[0] ?? null;
  const cycleEnd = cycle ? Math.min(cycle.ended_at ?? now,cycle.started_at+DAY) : 0;
  const visibleCycle = ({updated_by, ...fields}: Cycle) => isManager ? {...fields, updated_by} : fields;
  let detail = null;
  if (cycle) {
    const cFrom = cycle.started_at - MAX_GAP;
    const cTo = cycleEnd + MAX_GAP;
    const reuseDay = dayEnd > start && cFrom >= dayFrom && cTo <= dayTo;
    const [cycleRows, marksRes] = await Promise.all([
      reuseDay ? Promise.resolve(dayRows) : fetchReadings(db, device, cFrom, cTo),
      db.prepare(`SELECT timestamp,phase${isManager?',updated_by':''} FROM pilot_phase_marks WHERE device_id=? AND cycle_id=? ORDER BY timestamp LIMIT 100`)
        .bind(device, cycle.id).all(),
    ]);
    const scopedRows = cycleRows.filter(r => r.timestamp >= cycle.started_at && r.timestamp <= cycleEnd);
    const autoPhases = segmentWashPhases(scopedRows);
    const baseline = estimateWashEta(cycle, recent.results, null, now);
    const eta = baseline?.status==='ready' && baseline.max_minutes!=null && baseline.max_minutes<=8
      ? estimateWashEta(cycle, recent.results, autoPhases, now) : baseline;
    detail = {
      ...visibleCycle(cycle),
      energy: computeEnergy(cycleRows, cycle.started_at, cycleEnd),
      chart: computeSeries(cycleRows, cycle.started_at, cycleEnd, 60_000),
      marks: marksRes.results,
      auto_phases: autoPhases,
      eta,
    };
  }
  const list = recent.results.map(visibleCycle);
  if (pilotCache.size >= PILOT_CACHE_MAX) {
    const oldest = pilotCache.keys().next().value;
    if (oldest !== undefined) pilotCache.delete(oldest);
  }
  const ttl = date < dayKey(now) ? PILOT_CACHE_PAST_TTL : PILOT_CACHE_TODAY_TTL;
  pilotCache.set(cacheKey, { expires: now + ttl, stats, chart, list, cycle: detail });
  return {...summary, stats, chart, list, cycle:detail};
}

export async function editCycle(db: D1Database, data: any, actorEmail: string | null = null) {
  const bindings = await readBindings(db);
  if (!bindings.length) throw Error('请先绑定洗衣机');
  const device = collectorDevice(data.device_id);
  if (!bindings.some(binding => binding.device_id === device)) throw Error('洗衣机绑定已变化，请刷新后重试');
  const now = Date.now();
  if (data.action === 'create') {
    const start = validateTime(data.started_at,now);
    const end = validateTime(data.ended_at,now);
    if (end <= start || end-start > DAY) throw Error('洗程结束时间应晚于开始，时长最多 24 小时');
    const id = crypto.randomUUID();
    await db.prepare("INSERT INTO pilot_wash_cycles(device_id,id,started_at,ended_at,outcome,event_at,source,updated_by) VALUES(?,?,?,?,'complete',?,'manual',?)")
      .bind(device,id,start,end,now,actorEmail).run();
    clearPilotCache(device, db);
    return { id };
  }
  const id = identifier(data.cycle_id);
  const cycle = await db.prepare('SELECT * FROM pilot_wash_cycles WHERE device_id=? AND id=?').bind(device,id).first<Cycle>();
  if (!cycle) throw Error('未找到该洗程');
  if (data.action === 'program') {
    if (data.program !== null && !programs.includes(data.program)) throw Error('程序标签无效');
    await db.prepare('UPDATE pilot_wash_cycles SET program=?,updated_by=? WHERE device_id=? AND id=?').bind(data.program,actorEmail,device,id).run();
  } else if (data.action === 'phase') {
    const time = validateTime(data.timestamp, Math.min(cycle.ended_at ?? now,cycle.started_at+DAY));
    if (time < cycle.started_at || (data.phase !== null && !phases.includes(data.phase))) throw Error('阶段标签或时间无效');
    if (data.phase === null) {
      await db.prepare('DELETE FROM pilot_phase_marks WHERE device_id=? AND cycle_id=? AND timestamp=?').bind(device,id,time).run();
    } else {
      await db.prepare(`INSERT INTO pilot_phase_marks(device_id,cycle_id,timestamp,phase,updated_by)
        SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM pilot_phase_marks WHERE device_id=? AND cycle_id=?)<100
            OR EXISTS(SELECT 1 FROM pilot_phase_marks WHERE device_id=? AND cycle_id=? AND timestamp=?)
        ON CONFLICT(device_id,cycle_id,timestamp) DO UPDATE SET phase=excluded.phase,updated_by=excluded.updated_by`)
        .bind(device,id,time,data.phase,actorEmail,device,id,device,id,time).run();
    }
  } else throw Error('未知洗程操作');
  clearPilotCache(device, db);
  return {id};
}
