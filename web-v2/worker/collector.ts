import { readingSource } from '../lib/meter-source.mjs';

type Store = { DB: D1Database };
type AuthCacheEntry =
  | { expires: number; kind: 'scoped'; device_id: string }
  | { expires: number; kind: 'legacy' }
  | { expires: number; kind: 'none' };

export type PilotBinding = { device_id: string; name: string; bound_at: number; floor_number?: number; location?: string };
const PILOT_BINDING = 'washer_pilot';
const PILOT_BINDINGS = 'washer_pilots';
const MAX_PILOT_BINDINGS = 20;
const pilotInvalidators = new Set<(device?: string, db?: D1Database) => void>();

export function registerPilotCacheInvalidator(fn: (device?: string, db?: D1Database) => void) {
  pilotInvalidators.add(fn);
}

function invalidatePilotCache(device?: string, db?: D1Database) {
  for (const fn of pilotInvalidators) fn(device, db);
}

export type UnifiedDeviceInventoryItem = {
  device_id: string;
  name: string;
  registered: boolean;
  registered_name: string | null;
  kind: 'appliance' | 'floor' | null;
  created_at: number | null;
  floor_number: number | null;
  pilot_bound: boolean;
  pilot_name: string | null;
  key_count: number;
  key_hints: string[];
  unkeyed_active: boolean;
  gateway_online: boolean;
  collecting: boolean;
  power: number | null;
  quality: string | null;
  data_source: string;
  state: string;
  connection: string | null;
  mode: string | null;
  pending: number | null;
  last_reading_at: number | null;
  last_gateway_at: number | null;
  last_upload_at: number | null;
};

const AUTH_CACHE_TTL = 30_000;
const AUTH_CACHE_MAX = 128;
let authCache = new WeakMap<D1Database, Map<string, AuthCacheEntry>>();

export function clearCollectorAuthCache(db?: D1Database) {
  if (!db) {
    authCache = new WeakMap<D1Database, Map<string, AuthCacheEntry>>();
    return;
  }
  authCache.delete(db);
}

const hash = async (s: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), (x) =>
    x.toString(16).padStart(2, '0'),
  ).join('');
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, '0')).join('');

export function collectorDevice(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) || value.toLowerCase().startsWith('demo-')) {
    throw Error('设备编号无效');
  }
  return value;
}

function safeJson(raw: string | null | undefined): any {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readLegacyBinding(db: D1Database): Promise<PilotBinding | null> {
  const row = await db.prepare('SELECT value FROM settings_v2 WHERE id=?').bind(PILOT_BINDING).first<{ value: string }>();
  return row ? JSON.parse(row.value) : null;
}

async function bindingSnapshot(db: D1Database) {
  const row = await db.prepare('SELECT value FROM settings_v2 WHERE id=?').bind(PILOT_BINDINGS).first<{ value: string }>();
  if (row) {
    try {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed)) return { list: parsed as PilotBinding[], previous: row.value };
    } catch {
      // fall through to legacy
    }
  }
  const legacy = await readLegacyBinding(db);
  return { list: legacy ? [legacy] : [], previous: row?.value ?? null };
}

export async function readBindings(db: D1Database): Promise<PilotBinding[]> {
  return (await bindingSnapshot(db)).list;
}

async function persistBindings(db: D1Database, list: PilotBinding[], previous: string | null) {
  // The batch updates both representations together. A concurrent editor must reload.
  const [write] = await db.batch([
    db.prepare(
      `INSERT INTO settings_v2(id,value) VALUES(?,?)
      ON CONFLICT(id) DO UPDATE SET value=excluded.value WHERE settings_v2.value IS ?`,
    ).bind(PILOT_BINDINGS, JSON.stringify(list), previous),
    list.length
      ? db.prepare(
          `INSERT INTO settings_v2(id,value)
          SELECT ?,json_extract(value,'$[0]') FROM settings_v2 WHERE id=? AND changes()>0
          ON CONFLICT(id) DO UPDATE SET value=excluded.value`,
        ).bind(PILOT_BINDING, PILOT_BINDINGS)
      : db.prepare('DELETE FROM settings_v2 WHERE id=? AND changes()>0').bind(PILOT_BINDING),
  ]);
  if (!write.meta.changes) throw Error('洗衣机绑定已被更新，请刷新后重试');
}

export async function bindPilot(db: D1Database, data: any) {
  const device = collectorDevice(data.device_id);
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || name.length > 32) throw Error('请填写 1–32 个字符的洗衣机名称');
  const entry = await db.prepare('SELECT kind FROM devices_v21 WHERE id=?').bind(device).first<{ kind: string }>();
  if (entry?.kind === 'floor') throw Error('请绑定单台洗衣机的插座编号');
  const { list: current, previous } = await bindingSnapshot(db);
  const idx = current.findIndex((b) => b.device_id === device);
  if (idx === -1 && current.length >= MAX_PILOT_BINDINGS) throw Error(`最多绑定 ${MAX_PILOT_BINDINGS} 台洗衣机`);
  // A name-only edit from older clients must preserve any assigned location.
  const floor = data.floor_number === undefined ? current[idx]?.floor_number : data.floor_number;
  if (floor != null && (!Number.isInteger(floor) || floor < 1 || floor > 100)) throw Error('楼层应为 1 至 100 的整数');
  const location = data.location === undefined ? current[idx]?.location : data.location;
  if (location != null && (typeof location !== 'string' || location.trim().length > 32)) throw Error('位置最多 32 个字符');
  const binding: PilotBinding = {
    ...(floor != null ? {floor_number:floor} : {}),
    ...(location?.trim() ? {location:location.trim()} : {}),
    device_id: device,
    name,
    bound_at: idx >= 0 ? current[idx].bound_at : Date.now(),
  };
  const next = idx >= 0 ? current.map((b, i) => (i === idx ? binding : b)) : [...current, binding];
  await persistBindings(db, next, previous);
  invalidatePilotCache(device, db);
  return { ...binding, bindings: next };
}

export async function unbindPilot(db: D1Database, deviceId: unknown) {
  const device = collectorDevice(deviceId);
  const { list: current, previous } = await bindingSnapshot(db);
  const next = current.filter((b) => b.device_id !== device);
  if (next.length === current.length) throw Error('未找到该洗衣机绑定');
  await persistBindings(db, next, previous);
  invalidatePilotCache(device, db);
  return { bindings: next };
}

export async function collectorAuthorized(env: Store, bearer: string, device: string) {
  if (!/^Bearer gml_[a-f0-9]{64}$/.test(bearer)) return false;
  const digest = await hash(bearer.slice(7));
  const now = Date.now();
  let dbCache = authCache.get(env.DB);
  const cached = dbCache?.get(digest);
  if (cached && cached.expires > now) {
    if (cached.kind === 'scoped') return cached.device_id === device;
    return cached.kind === 'legacy';
  }
  if (cached) dbCache?.delete(digest);

  const scoped = await env.DB.prepare('SELECT value FROM settings_v2 WHERE id=?').bind('collector:' + digest).first<{ value: string }>();
  let entry: AuthCacheEntry;
  if (scoped) {
    const parsed = safeJson(scoped.value);
    entry = typeof parsed?.device_id === 'string'
      ? { expires: now + AUTH_CACHE_TTL, kind: 'scoped', device_id: parsed.device_id }
      : { expires: now + AUTH_CACHE_TTL, kind: 'none' };
  } else {
    const legacy = await env.DB.prepare("SELECT value FROM settings_v2 WHERE id='ingest_key_hash'").first<{ value: string }>();
    const legacyDigest = safeJson(legacy?.value);
    entry = legacy && legacyDigest === digest
      ? { expires: now + AUTH_CACHE_TTL, kind: 'legacy' }
      : { expires: now + AUTH_CACHE_TTL, kind: 'none' };
  }

  if (!dbCache) {
    dbCache = new Map<string, AuthCacheEntry>();
    authCache.set(env.DB, dbCache);
  }
  if (dbCache.size >= AUTH_CACHE_MAX) {
    const oldest = dbCache.keys().next().value;
    if (oldest !== undefined) dbCache.delete(oldest);
  }
  dbCache.set(digest, entry);
  if (entry.kind === 'scoped') return entry.device_id === device;
  return entry.kind === 'legacy';
}

async function register(env: Store, device: string) {
  const existing = await env.DB.prepare('SELECT kind FROM devices_v21 WHERE id=?').bind(device).first<{ kind: string }>();
  if (existing?.kind === 'floor') throw Error('此编号属于楼层总表，请使用单电器插座编号');
  await env.DB.prepare("INSERT INTO devices_v21(id,name,kind,created_at)VALUES(?,?,'appliance',?)ON CONFLICT(id)DO NOTHING")
    .bind(device, '智能插座 ' + device, Date.now())
    .run();
}

export async function connectCollector(env: Store, bearer: string, input: any) {
  const device = collectorDevice(input.device_id);
  if (!(await collectorAuthorized(env, bearer, device))) return null;
  await register(env, device);
  return { ok: true, device_id: device, scope: 'upload_only' };
}

export async function bindCollector(env: Store, input: any) {
  const device = collectorDevice(input?.device_id);
  await register(env, device);
  let note: string | null = null;
  if (input?.note != null && input.note !== '') {
    if (typeof input.note !== 'string') throw Error('密钥备注格式无效');
    const trimmed = input.note.trim();
    if (trimmed.length > 60) throw Error('密钥备注最多 60 个字符');
    note = trimmed || null;
  }
  const replaceExisting = Boolean(input?.replace_existing);
  const key = 'gml_' + random(),
    digest = await hash(key),
    now = Date.now();
  const key_hint = 'gml_' + key.slice(4, 10) + '…' + key.slice(-4);
  const insertStmt = env.DB.prepare('INSERT INTO settings_v2(id,value)VALUES(?,?)').bind(
    'collector:' + digest,
    JSON.stringify({ device_id: device, created_at: now, scope: 'upload_only', key_hint, note }),
  );
  let revoked_previous = 0;
  if (replaceExisting) {
    const existing = (
      await env.DB.prepare("SELECT id, value FROM settings_v2 WHERE id >= 'collector:' AND id < 'collector;'").all<{ id: string; value: string }>()
    ).results;
    const deletes = existing
      .filter((row) => safeJson(row.value)?.device_id === device)
      .map((row) => env.DB.prepare('DELETE FROM settings_v2 WHERE id=?').bind(row.id));
    const results = await env.DB.batch([...deletes, insertStmt]);
    revoked_previous = results.slice(0, deletes.length).reduce((s, r) => s + (r.meta.changes || 0), 0);
  } else {
    await insertStmt.run();
  }
  clearCollectorAuthCache(env.DB);
  return { id: digest, key, device_id: device, key_hint, note, created_at: now, scope: 'upload_only', revoked_previous };
}

export async function listCollectorKeys(env: Store) {
  const [keyRows, legacyRow, pilotRows, deviceRows, placementRows, liveRows, gwRows] = await Promise.all([
    env.DB.prepare("SELECT id, value FROM settings_v2 WHERE id >= 'collector:' AND id < 'collector;'").all<{ id: string; value: string }>(),
    env.DB.prepare("SELECT id FROM settings_v2 WHERE id = 'ingest_key_hash'").first<{ id: string }>(),
    env.DB.prepare("SELECT id, value FROM settings_v2 WHERE id IN ('washer_pilots', 'washer_pilot')").all<{ id: string; value: string }>(),
    env.DB.prepare('SELECT id, name, kind, created_at FROM devices_v21').all<{
      id: string;
      name: string;
      kind: 'appliance' | 'floor';
      created_at: number;
    }>(),
    env.DB.prepare(
      'SELECT p.device_id, p.floor_id, f.number AS floor_number FROM placements_v21 p JOIN floors_v21 f ON f.id = p.floor_id WHERE p.valid_to IS NULL',
    ).all<{ device_id: string; floor_id: string; floor_number: number }>(),
    env.DB.prepare('SELECT device_id, payload, received_at FROM live_v2').all<{ device_id: string; payload: string; received_at: number }>(),
    env.DB.prepare('SELECT device_id, reported_at, received_at, payload FROM pilot_gateway_status').all<{
      device_id: string;
      reported_at: number;
      received_at: number;
      payload: string;
    }>(),
  ]);

  const pilotMap = new Map<string, string>();
  const pilotsRow = pilotRows.results.find((r) => r.id === 'washer_pilots');
  const parsedPilots = safeJson(pilotsRow?.value);
  if (Array.isArray(parsedPilots)) {
    for (const item of parsedPilots) {
      if (item && typeof item.device_id === 'string') {
        pilotMap.set(item.device_id, typeof item.name === 'string' ? item.name : item.device_id);
      }
    }
  } else {
    const legacyPilot = pilotRows.results.find((r) => r.id === 'washer_pilot');
    const item = safeJson(legacyPilot?.value);
    if (item && typeof item.device_id === 'string') {
      pilotMap.set(item.device_id, typeof item.name === 'string' ? item.name : item.device_id);
    }
  }

  const deviceMap = new Map(deviceRows.results.map((d) => [d.id, d]));
  const placementMap = new Map(placementRows.results.map((p) => [p.device_id, p]));
  const liveMap = new Map(liveRows.results.map((l) => [l.device_id, l]));
  const gwMap = new Map(gwRows.results.map((g) => [g.device_id, g]));
  const now = Date.now();

  const keys = keyRows.results.map((row) => {
    const digest = row.id.slice('collector:'.length);
    const parsed = safeJson(row.value) || {};
    const device_id = typeof parsed.device_id === 'string' ? parsed.device_id : '';
    const liveAt = liveMap.get(device_id)?.received_at ?? null;
    const gwAt = gwMap.get(device_id)?.received_at ?? null;
    const last_upload_at = liveAt !== null && gwAt !== null ? Math.max(liveAt, gwAt) : (liveAt ?? gwAt);
    return {
      id: digest,
      device_id,
      device_name: pilotMap.get(device_id) ?? deviceMap.get(device_id)?.name ?? null,
      pilot_bound: pilotMap.has(device_id),
      created_at: typeof parsed.created_at === 'number' ? parsed.created_at : null,
      key_hint: typeof parsed.key_hint === 'string' && parsed.key_hint ? parsed.key_hint : `历史密钥 #${digest.slice(0, 8)}`,
      note: typeof parsed.note === 'string' && parsed.note ? parsed.note : null,
      scope: typeof parsed.scope === 'string' ? parsed.scope : 'upload_only',
      last_upload_at,
      gateway_online: last_upload_at !== null && now - last_upload_at < 90_000,
    };
  });
  keys.sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0) || a.device_id.localeCompare(b.device_id));

  const keysByDevice = new Map<string, typeof keys>();
  for (const keyItem of keys) {
    if (!keyItem.device_id) continue;
    const list = keysByDevice.get(keyItem.device_id) || [];
    list.push(keyItem);
    keysByDevice.set(keyItem.device_id, list);
  }

  const allDeviceIds = new Set<string>();
  for (const id of keysByDevice.keys()) allDeviceIds.add(id);
  for (const id of deviceMap.keys()) allDeviceIds.add(id);
  for (const id of pilotMap.keys()) allDeviceIds.add(id);
  for (const id of liveMap.keys()) allDeviceIds.add(id);
  for (const id of gwMap.keys()) allDeviceIds.add(id);

  const devices: UnifiedDeviceInventoryItem[] = [...allDeviceIds].map((id) => {
    const deviceRow = deviceMap.get(id);
    const placementRow = placementMap.get(id);
    const liveRow = liveMap.get(id) ?? null;
    const gwRow = gwMap.get(id) ?? null;
    const livePayload = safeJson(liveRow?.payload);
    const gwPayload = safeJson(gwRow?.payload);
    const deviceKeys = keysByDevice.get(id) || [];
    const liveAt = liveRow?.received_at ?? null;
    const gwAt = gwRow?.received_at ?? null;
    const last_upload_at = liveAt !== null && gwAt !== null ? Math.max(liveAt, gwAt) : (liveAt ?? gwAt);
    const liveTimestamp = typeof livePayload?.timestamp === 'number' ? livePayload.timestamp : null;
    const gateway_online = last_upload_at !== null && now - last_upload_at < 90_000;
    const collecting = Boolean(liveTimestamp !== null && now - liveTimestamp < 90_000 && liveAt !== null && now - liveAt < 90_000);
    const state =
      (typeof gwPayload?.state === 'string' && gwPayload.state) ||
      (typeof livePayload?.state === 'string' && livePayload.state) ||
      'unknown';

    return {
      device_id: id,
      name: pilotMap.get(id) ?? deviceRow?.name ?? id,
      registered: Boolean(deviceRow),
      registered_name: deviceRow?.name ?? null,
      kind: deviceRow?.kind ?? null,
      created_at: deviceRow?.created_at ?? null,
      floor_number: placementRow?.floor_number ?? null,
      pilot_bound: pilotMap.has(id),
      pilot_name: pilotMap.get(id) ?? null,
      key_count: deviceKeys.length,
      key_hints: deviceKeys.map((k) => k.key_hint),
      unkeyed_active: deviceKeys.length === 0 && (liveRow != null || gwRow != null),
      gateway_online,
      collecting,
      power: typeof livePayload?.power === 'number' && Number.isFinite(livePayload.power) ? livePayload.power : null,
      data_source: readingSource(livePayload),
      quality: typeof livePayload?.quality === 'string' ? livePayload.quality : null,
      state,
      connection: typeof gwPayload?.connection === 'string' ? gwPayload.connection : null,
      mode: typeof gwPayload?.mode === 'string' ? gwPayload.mode : null,
      pending: typeof gwPayload?.pending === 'number' && Number.isFinite(gwPayload.pending) ? gwPayload.pending : null,
      last_reading_at: liveAt,
      last_gateway_at: gwAt,
      last_upload_at,
    };
  });

  devices.sort(
    (a, b) =>
      Number(b.gateway_online) - Number(a.gateway_online) ||
      Number(b.pilot_bound) - Number(a.pilot_bound) ||
      (b.last_upload_at ?? -1) - (a.last_upload_at ?? -1) ||
      a.device_id.localeCompare(b.device_id),
  );

  const legacy_key_configured = Boolean(legacyRow);
  const summary = {
    total_devices: devices.length,
    online_meters: devices.filter((d) => d.gateway_online).length,
    collecting_meters: devices.filter((d) => d.collecting).length,
    registered_devices: devices.filter((d) => d.registered).length,
    pilot_bound_devices: devices.filter((d) => d.pilot_bound).length,
    dedicated_keys: keys.length,
    legacy_key_configured,
  };

  return { keys, legacy_key_configured, devices, summary };
}

export async function saveCollectorDevice(env: Store, input: any) {
  const device = collectorDevice(input?.device_id);
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 32) throw Error('请填写 1–32 个字符的设备名称');

  const existing = await env.DB.prepare('SELECT id, kind FROM devices_v21 WHERE id=?').bind(device).first<{ id: string; kind: 'appliance' | 'floor' }>();
  if (input?.kind !== undefined && existing && existing.kind !== input.kind) {
    throw Error('设备量测范围登记后不可更换；请使用不同设备编号，避免历史混算');
  }
  if (existing?.kind === 'floor' && input?.kind === 'appliance') {
    throw Error('此编号属于楼层总表，不能改为单电器插座');
  }

  await env.DB.prepare(
    "INSERT INTO devices_v21(id, name, kind, created_at) VALUES(?, ?, 'appliance', ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name",
  )
    .bind(device, name, Date.now())
    .run();

  const bindings = await readBindings(env.DB);
  let pilot_updated = false;
  if (bindings.some((b) => b.device_id === device)) {
    await bindPilot(env.DB, { device_id: device, name });
    pilot_updated = true;
  }

  return { ok: true, device_id: device, name, kind: existing?.kind ?? 'appliance', pilot_updated };
}

export async function deleteCollectorDevice(env: Store, input: any) {
  const device = collectorDevice(input?.device_id);
  const bindings = await readBindings(env.DB);
  if (bindings.some((b) => b.device_id === device)) {
    throw Error('请先解绑洗衣机看板后再移除设备记录');
  }

  const [liveRow, gwRow, keyRows] = await Promise.all([
    env.DB.prepare('SELECT received_at FROM live_v2 WHERE device_id=?').bind(device).first<{ received_at: number }>(),
    env.DB.prepare('SELECT received_at FROM pilot_gateway_status WHERE device_id=?').bind(device).first<{ received_at: number }>(),
    env.DB.prepare("SELECT id, value FROM settings_v2 WHERE id >= 'collector:' AND id < 'collector;'").all<{ id: string; value: string }>(),
  ]);

  const liveAt = liveRow?.received_at ?? null;
  const gwAt = gwRow?.received_at ?? null;
  const lastUploadAt = liveAt !== null && gwAt !== null ? Math.max(liveAt, gwAt) : (liveAt ?? gwAt);
  if (lastUploadAt !== null && Date.now() - lastUploadAt < 90_000) {
    throw Error('设备当前正在在线上传，请先停止网关或吊销密钥');
  }

  const matchingKeys = keyRows.results.filter((row) => safeJson(row.value)?.device_id === device);
  const revokeKeys = input?.revoke_keys !== false;
  if (!revokeKeys && matchingKeys.length > 0) {
    throw Error('该设备仍有未吊销的采集密钥，请先吊销密钥');
  }

  const clearLive = input?.clear_live !== false;
  const statements: D1PreparedStatement[] = [
    ...(revokeKeys ? matchingKeys.map((row) => env.DB.prepare('DELETE FROM settings_v2 WHERE id=?').bind(row.id)) : []),
    env.DB.prepare('DELETE FROM placements_v21 WHERE device_id=?').bind(device),
    env.DB.prepare('DELETE FROM devices_v21 WHERE id=?').bind(device),
    ...(clearLive
      ? [
          env.DB.prepare('DELETE FROM live_v2 WHERE device_id=?').bind(device),
          env.DB.prepare('DELETE FROM pilot_gateway_status WHERE device_id=?').bind(device),
        ]
      : []),
  ];

  await env.DB.batch(statements);
  if (revokeKeys && matchingKeys.length > 0) clearCollectorAuthCache(env.DB);

  return {
    ok: true,
    device_id: device,
    revoked_keys: revokeKeys ? matchingKeys.length : 0,
    cleared_live: clearLive,
  };
}

export async function revokeCollectorKey(env: Store, input: any) {
  if (input?.legacy === true) {
    const res = await env.DB.prepare("DELETE FROM settings_v2 WHERE id = 'ingest_key_hash'").run();
    clearCollectorAuthCache(env.DB);
    return { ok: true, revoked: res.meta.changes || 0 };
  }
  if (typeof input?.id === 'string') {
    if (!/^[a-f0-9]{64}$/.test(input.id)) throw Error('密钥标识无效');
    const res = await env.DB.prepare('DELETE FROM settings_v2 WHERE id = ?').bind('collector:' + input.id).run();
    clearCollectorAuthCache(env.DB);
    return { ok: true, revoked: res.meta.changes || 0 };
  }
  if (typeof input?.device_id === 'string') {
    const device = collectorDevice(input.device_id);
    const rows = (
      await env.DB.prepare("SELECT id, value FROM settings_v2 WHERE id >= 'collector:' AND id < 'collector;'").all<{ id: string; value: string }>()
    ).results;
    const deletes = rows
      .filter((row) => safeJson(row.value)?.device_id === device)
      .map((row) => env.DB.prepare('DELETE FROM settings_v2 WHERE id = ?').bind(row.id));
    if (!deletes.length) return { ok: true, revoked: 0 };
    const results = await env.DB.batch(deletes);
    clearCollectorAuthCache(env.DB);
    return { ok: true, revoked: results.reduce((s, r) => s + (r.meta.changes || 0), 0) };
  }
  throw Error('请指定要吊销的密钥或设备编号');
}

export async function pairingCode(env: Store, input: any) {
  const device = collectorDevice(input.device_id);
  const code = random(),
    expires = Date.now() + 120000;
  await env.DB.prepare("DELETE FROM settings_v2 WHERE id LIKE 'pairing:%' AND CAST(json_extract(value,'$.expires_at')AS INTEGER)<?")
    .bind(Date.now())
    .run();
  await env.DB.prepare('INSERT INTO settings_v2(id,value)VALUES(?,?)')
    .bind('pairing:' + (await hash(code)), JSON.stringify({ device_id: device, expires_at: expires }))
    .run();
  return { url: 'greenpowerlab://pair?code=' + code, expires_at: expires };
}

export async function redeemCollector(env: Store, input: any) {
  if (typeof input.code !== 'string' || !/^[a-f0-9]{64}$/.test(input.code)) return null;
  // DELETE RETURNING atomically consumes the code, including concurrent redeems.
  const row = await env.DB.prepare('DELETE FROM settings_v2 WHERE id=? RETURNING value')
    .bind('pairing:' + (await hash(input.code)))
    .first<{ value: string }>();
  if (!row) return null;
  const value = JSON.parse(row.value);
  if (value.expires_at < Date.now()) return null;
  return bindCollector(env, { device_id: value.device_id });
}
