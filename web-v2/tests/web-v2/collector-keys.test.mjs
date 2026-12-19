import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes('/worker/') && /^\.\/[a-z-]+$/.test(specifier)) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});

const {
  bindCollector,
  clearCollectorAuthCache,
  collectorAuthorized,
  deleteCollectorDevice,
  listCollectorKeys,
  revokeCollectorKey,
  saveCollectorDevice,
} = await import('../../worker/collector.ts');
const { campusRoute } = await import('../../worker/campus.ts');
const { bindPilot, clearPilotCache, editCycle, readBindings, readPilot, syncPilot } =
  await import('../../worker/pilot.ts');
const { default: workerApp, analytics, clearAnalyticsCache, clearIndexCaches, cte } =
  await import('../../worker/index.ts');
const { scopeSQL } = await import('../../lib/campus-v21.mjs');
const { dayKey } = await import('../../lib/energy-v2.mjs');

function createD1(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const file of [
    '0001_energy.sql',
    '0002_campus.sql',
    '0003_washer_pilot.sql',
    '0004_pilot_audit.sql',
    '0005_d1_read_indexes.sql',
  ]) {
    sqlite.exec(readFileSync(new URL('../../migrations/' + file, import.meta.url), 'utf8'));
  }
  const queries = [];
  const bind = (sql, args = []) => {
    const stmt = sqlite.prepare(sql);
    const exec = () => {
      queries.push(sql);
      return { meta: { changes: Number(stmt.run(...args).changes) } };
    };
    return {
      first: async () => {
        queries.push(sql);
        return stmt.get(...args) ?? null;
      },
      all: async () => {
        queries.push(sql);
        return { results: stmt.all(...args) };
      },
      run: async () => exec(),
      exec,
    };
  };
  return {
    sqlite,
    queries,
    db: {
      prepare: (sql) => ({ ...bind(sql), bind: (...args) => bind(sql, args) }),
      async batch(statements) {
        sqlite.exec('BEGIN');
        try {
          const rows = statements.map((stmt) => stmt.exec());
          sqlite.exec('COMMIT');
          return rows;
        } catch (error) {
          sqlite.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
}

test('collector key lifecycle: bind, masked hint, note validation, rotation, listing, and revocation', async (t) => {
  const { db, sqlite, queries } = createD1(t);
  const env = { DB: db };
  const now = Date.now();

  await assert.rejects(
    bindCollector(env, { device_id: 'company-pi-01', note: 'x'.repeat(61) }),
    /密钥备注最多 60 个字符/,
  );

  const first = await bindCollector(env, {
    device_id: 'company-pi-01',
    note: '  公司测试树莓派  ',
  });
  assert.match(first.key, /^gml_[a-f0-9]{64}$/);
  assert.match(first.id, /^[a-f0-9]{64}$/);
  assert.equal(first.device_id, 'company-pi-01');
  assert.equal(first.note, '公司测试树莓派');
  assert.equal(first.scope, 'upload_only');
  assert.equal(first.revoked_previous, 0);
  assert.equal(first.key_hint, `gml_${first.key.slice(4, 10)}…${first.key.slice(-4)}`);

  // Plaintext key must never appear anywhere in settings_v2
  const storedRows = sqlite.prepare('SELECT id, value FROM settings_v2').all();
  for (const row of storedRows) {
    assert.ok(!row.id.includes(first.key));
    assert.ok(!row.value.includes(first.key));
  }

  assert.equal(await collectorAuthorized(env, `Bearer ${first.key}`, 'company-pi-01'), true);
  assert.equal(await collectorAuthorized(env, `Bearer ${first.key}`, 'washer-01'), false);

  // Add a legacy collector row without key_hint, a legacy ingest_key_hash, pilot binding, and live status
  const legacyDigest = 'b'.repeat(64);
  sqlite.prepare('INSERT INTO settings_v2(id, value) VALUES(?, ?)').run(
    'collector:' + legacyDigest,
    JSON.stringify({ device_id: 'washer-01', created_at: now - 5000, scope: 'upload_only' }),
  );
  sqlite.prepare('INSERT INTO settings_v2(id, value) VALUES(?, ?)').run(
    'ingest_key_hash',
    JSON.stringify('c'.repeat(64)),
  );
  await bindPilot(db, { device_id: 'washer-01', name: '一号洗衣机' });
  sqlite.prepare('INSERT INTO live_v2(device_id, payload, received_at) VALUES(?, ?, ?)').run(
    'washer-01',
    JSON.stringify({ timestamp: now - 10_000, power: 120 }),
    now - 10_000,
  );
  sqlite.prepare('INSERT INTO pilot_gateway_status(device_id, reported_at, received_at, payload) VALUES(?, ?, ?, ?)').run(
    'company-pi-01',
    now - 120_000,
    now - 120_000,
    JSON.stringify({ connection: 'receiving', state: 'off', pending: 0 }),
  );

  queries.length = 0;
  const listed = await listCollectorKeys(env);
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);
  assert.equal(listed.legacy_key_configured, true);
  assert.equal(listed.keys.length, 2);

  const companyItem = listed.keys.find((k) => k.device_id === 'company-pi-01');
  const washerItem = listed.keys.find((k) => k.device_id === 'washer-01');
  assert.equal(companyItem.note, '公司测试树莓派');
  assert.equal(companyItem.pilot_bound, false);
  assert.equal(companyItem.gateway_online, false);
  assert.equal(companyItem.last_upload_at, now - 120_000);

  assert.equal(washerItem.key_hint, `历史密钥 #${legacyDigest.slice(0, 8)}`);
  assert.equal(washerItem.device_name, '一号洗衣机');
  assert.equal(washerItem.pilot_bound, true);
  assert.equal(washerItem.gateway_online, true);

  // Atomic rotation on company-pi-01 should revoke first key but leave washer-01 intact
  const rotated = await bindCollector(env, {
    device_id: 'company-pi-01',
    note: '轮换后的密钥',
    replace_existing: true,
  });
  assert.equal(rotated.revoked_previous, 1);
  assert.equal(await collectorAuthorized(env, `Bearer ${first.key}`, 'company-pi-01'), false);
  assert.equal(await collectorAuthorized(env, `Bearer ${rotated.key}`, 'company-pi-01'), true);

  // Revoke by id
  await assert.rejects(revokeCollectorKey(env, { id: 'not-hex' }), /密钥标识无效/);
  await assert.rejects(revokeCollectorKey(env, {}), /请指定要吊销的密钥或设备编号/);
  const revSingle = await revokeCollectorKey(env, { id: rotated.id });
  assert.deepEqual(revSingle, { ok: true, revoked: 1 });
  assert.equal(await collectorAuthorized(env, `Bearer ${rotated.key}`, 'company-pi-01'), false);

  // Issue two keys for another device and revoke by device_id
  const devA = await bindCollector(env, { device_id: 'lab-pi-02' });
  const devB = await bindCollector(env, { device_id: 'lab-pi-02' });
  const revByDevice = await revokeCollectorKey(env, { device_id: 'lab-pi-02' });
  assert.deepEqual(revByDevice, { ok: true, revoked: 2 });
  assert.equal(await collectorAuthorized(env, `Bearer ${devA.key}`, 'lab-pi-02'), false);
  assert.equal(await collectorAuthorized(env, `Bearer ${devB.key}`, 'lab-pi-02'), false);

  // Revoke legacy key
  const revLegacy = await revokeCollectorKey(env, { legacy: true });
  assert.deepEqual(revLegacy, { ok: true, revoked: 1 });
  const afterLegacy = await listCollectorKeys(env);
  assert.equal(afterLegacy.legacy_key_configured, false);
  assert.equal(afterLegacy.keys.length, 1);
});

test('campusRoute GET /api/campus returns unregistered devices without scanning readings_v2', async (t) => {
  const { db, sqlite, queries } = createD1(t);
  const now = Date.now();
  sqlite.prepare("INSERT INTO devices_v21(id, name, kind, created_at) VALUES('registered-01', '已登记插座', 'appliance', ?)").run(now);
  sqlite.prepare('INSERT INTO live_v2(device_id, payload, received_at) VALUES(?, ?, ?)').run(
    'registered-01',
    JSON.stringify({ timestamp: now, power: 10 }),
    now,
  );
  sqlite.prepare('INSERT INTO live_v2(device_id, payload, received_at) VALUES(?, ?, ?)').run(
    'unreg-live',
    JSON.stringify({ timestamp: now, power: 20 }),
    now,
  );
  sqlite.prepare('INSERT INTO pilot_gateway_status(device_id, reported_at, received_at, payload) VALUES(?, ?, ?, ?)').run(
    'unreg-gw',
    now,
    now,
    JSON.stringify({ connection: 'receiving', state: 'off', pending: 0 }),
  );
  sqlite.prepare('INSERT INTO pilot_gateway_status(device_id, reported_at, received_at, payload) VALUES(?, ?, ?, ?)').run(
    'unreg-live',
    now,
    now,
    JSON.stringify({ connection: 'receiving', state: 'off', pending: 0 }),
  );
  // Historical row in readings_v2 for an old unregistered device should NOT trigger a scan
  sqlite.prepare("INSERT INTO readings_v2(device_id, timestamp, session_id, power, quality) VALUES('old-scan-only', ?, 's1', 5, 'calibrated')").run(now);

  queries.length = 0;
  const result = await campusRoute(
    new Request('https://example.com/api/campus', { method: 'GET' }),
    { DB: db },
    async () => ({}),
    () => '',
    {},
  );
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);
  assert.deepEqual(
    result.unregistered.map((r) => r.device_id),
    ['unreg-gw', 'unreg-live'],
  );
});

test('readPilot caches heavy readings_v2 queries within TTL and invalidates on syncPilot, editCycle, and clearPilotCache', async (t) => {
  clearPilotCache();
  const { db, sqlite, queries } = createD1(t);
  const now = Date.now();
  const today = dayKey(now);

  await bindPilot(db, { device_id: 'washer-cache', name: '缓存测试机' });
  sqlite.prepare('INSERT INTO live_v2(device_id, payload, received_at) VALUES(?, ?, ?)').run(
    'washer-cache',
    JSON.stringify({ timestamp: now - 2000, power: 250, quality: 'calibrated', session_id: 's1' }),
    now - 2000,
  );
  sqlite.prepare("INSERT INTO readings_v2(device_id, timestamp, session_id, power, energy, quality) VALUES('washer-cache', ?, 's1', 200, 1.0, 'calibrated')").run(now - 10_000);
  sqlite.prepare("INSERT INTO readings_v2(device_id, timestamp, session_id, power, energy, quality) VALUES('washer-cache', ?, 's1', 300, 1.001, 'calibrated')").run(now - 2000);

  // First readPilot hits readings_v2
  queries.length = 0;
  const first = await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.ok(queries.some((sql) => sql.includes('readings_v2')));
  assert.equal(first.chart.points.length > 0, true);

  // Update live_v2 power and ensure second readPilot serves cached readings_v2 while reading fresh live snapshot
  sqlite.prepare('UPDATE live_v2 SET payload=?, received_at=? WHERE device_id=?').run(
    JSON.stringify({ timestamp: now, power: 420, quality: 'calibrated', session_id: 's1' }),
    now,
    'washer-cache',
  );
  queries.length = 0;
  const second = await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);
  assert.equal(second.live.power, 420);
  assert.deepEqual(second.stats, first.stats);

  // syncPilot empty heartbeat (events: []) does NOT invalidate readings_v2 pilotCache
  await syncPilot(db, 'washer-cache', {
    reported_at_ms: now,
    status: {
      connection: 'receiving',
      state: 'running',
      state_at_ms: now,
      collected_at_ms: now,
      uploaded_at_ms: now,
      pending: 0,
      mode: 'pi-hotspot',
      relay: 'on',
    },
    events: [],
  });
  queries.length = 0;
  const afterHeartbeat = await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);
  assert.equal(afterHeartbeat.state, 'running');

  // syncPilot with a cycle event DOES invalidate readings_v2 pilotCache
  await syncPilot(db, 'washer-cache', {
    reported_at_ms: now + 1000,
    status: {
      connection: 'receiving',
      state: 'running',
      state_at_ms: now + 1000,
      collected_at_ms: now + 1000,
      uploaded_at_ms: now + 1000,
      pending: 0,
      mode: 'pi-hotspot',
      relay: 'on',
    },
    events: [
      {
        event_type: 'cycle_started',
        cycle_id: 'cyc-evt-1',
        occurred_at_ms: now + 1000,
        started_at_ms: now,
      },
    ],
  });
  queries.length = 0;
  const afterEvent = await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), true);
  assert.equal(afterEvent.list.length, 1);

  // Hit cache again, then invalidate via editCycle
  queries.length = 0;
  await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);

  await editCycle(
    db,
    {
      device_id: 'washer-cache',
      action: 'create',
      started_at: now - 60_000,
      ended_at: now - 5_000,
    },
    'owner@example.com',
  );
  queries.length = 0;
  const afterEdit = await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), true);
  assert.equal(afterEdit.list.length, 2);

  // Hit cache again, then invalidate via clearPilotCache
  queries.length = 0;
  await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);

  clearPilotCache('washer-cache');
  queries.length = 0;
  await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), true);
});

test('collectorAuthorized caches auth lookups and invalidates on rotation, revocation, and POST /api/key', async (t) => {
  const { db, sqlite, queries } = createD1(t);
  const env = {
    DB: db,
    ADMIN_KEY: 'local-admin-secret',
    SESSION_SECRET: 'local-session-secret',
    APP_NAME: '绿电实验室',
    ASSETS: { fetch: async () => new Response('ok') },
  };
  clearCollectorAuthCache(db);

  const bound = await bindCollector(env, { device_id: 'pi-auth-01' });

  // First call hits settings_v2
  queries.length = 0;
  assert.equal(await collectorAuthorized(env, `Bearer ${bound.key}`, 'pi-auth-01'), true);
  assert.equal(queries.some((sql) => sql.includes('settings_v2')), true);

  // Second call hits in-isolate cache (0 D1 queries) and enforces device match
  queries.length = 0;
  assert.equal(await collectorAuthorized(env, `Bearer ${bound.key}`, 'pi-auth-01'), true);
  assert.equal(await collectorAuthorized(env, `Bearer ${bound.key}`, 'other-device'), false);
  assert.equal(queries.length, 0);

  // Rotating key invalidates auth cache immediately
  const rotated = await bindCollector(env, { device_id: 'pi-auth-01', replace_existing: true });
  assert.equal(await collectorAuthorized(env, `Bearer ${bound.key}`, 'pi-auth-01'), false);
  assert.equal(await collectorAuthorized(env, `Bearer ${rotated.key}`, 'pi-auth-01'), true);

  // Revoking key invalidates auth cache immediately
  await revokeCollectorKey(env, { id: rotated.id });
  assert.equal(await collectorAuthorized(env, `Bearer ${rotated.key}`, 'pi-auth-01'), false);

  // Legacy key rotation via POST /api/key invalidates cached legacy auth
  const loginRes = await workerApp.fetch(
    new Request('https://example.com/api/auth/login', {
      method: 'POST',
      headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: env.ADMIN_KEY }),
    }),
    env,
  );
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const key1Res = await workerApp.fetch(
    new Request('https://example.com/api/key', {
      method: 'POST',
      headers: { Origin: 'https://example.com', Cookie: cookie },
    }),
    env,
  );
  const { key: legacy1 } = await key1Res.json();
  assert.equal(await collectorAuthorized(env, `Bearer ${legacy1}`, 'any-pi'), true);

  // Warm cache hit
  queries.length = 0;
  assert.equal(await collectorAuthorized(env, `Bearer ${legacy1}`, 'any-pi'), true);
  assert.equal(queries.length, 0);

  // Rotate via POST /api/key -> old legacy key must immediately fail
  const key2Res = await workerApp.fetch(
    new Request('https://example.com/api/key', {
      method: 'POST',
      headers: { Origin: 'https://example.com', Cookie: cookie },
    }),
    env,
  );
  const { key: legacy2 } = await key2Res.json();
  assert.equal(await collectorAuthorized(env, `Bearer ${legacy1}`, 'any-pi'), false);
  assert.equal(await collectorAuthorized(env, `Bearer ${legacy2}`, 'any-pi'), true);
  assert.ok(sqlite);
});

test('unified listCollectorKeys inventory, saveCollectorDevice rename, and deleteCollectorDevice cleanup', async (t) => {
  const { db, sqlite, queries } = createD1(t);
  const env = {
    DB: db,
    ADMIN_KEY: 'local-admin-secret',
    SESSION_SECRET: 'local-session-secret',
    APP_NAME: '绿电实验室',
    ASSETS: { fetch: async () => new Response('ok') },
  };
  const now = Date.now();

  // Floor + registered placement for floor-placed plug
  sqlite.prepare("INSERT INTO floors_v21(id, number, created_at) VALUES('f-3', 3, ?)").run(now - 50_000);
  sqlite.prepare("INSERT INTO devices_v21(id, name, kind, created_at) VALUES('placed-plug', '3楼插座A', 'appliance', ?)").run(now - 40_000);
  sqlite.prepare("INSERT INTO placements_v21(id, device_id, floor_id, valid_from) VALUES('pl-1', 'placed-plug', 'f-3', ?)").run(now - 40_000);

  // Bound washer with dedicated key + online collecting snapshot
  const washerKey = await bindCollector(env, { device_id: 'washer-live', note: '现场洗衣机' });
  await bindPilot(db, { device_id: 'washer-live', name: '二号洗衣机' });
  sqlite.prepare('INSERT INTO live_v2(device_id, payload, received_at) VALUES(?, ?, ?)').run(
    'washer-live',
    JSON.stringify({ timestamp: now - 5_000, power: 345.6, quality: 'calibrated', state: 'running', session_id: 's1' }),
    now - 5_000,
  );
  sqlite.prepare('INSERT INTO pilot_gateway_status(device_id, reported_at, received_at, payload) VALUES(?, ?, ?, ?)').run(
    'washer-live',
    now - 4_000,
    now - 4_000,
    JSON.stringify({ connection: 'receiving', state: 'running', pending: 2, mode: 'socket-wifi', relay: 'on' }),
  );

  // Unkeyed active meter (uploading without dedicated key, e.g. via legacy key)
  sqlite.prepare("INSERT INTO settings_v2(id, value) VALUES('ingest_key_hash', ?)").run(JSON.stringify('d'.repeat(64)));
  sqlite.prepare('INSERT INTO live_v2(device_id, payload, received_at) VALUES(?, ?, ?)').run(
    'unkeyed-meter',
    JSON.stringify({ timestamp: now - 10_000, power: 88.2, quality: 'reference', state: 'running' }),
    now - 10_000,
  );

  // Offline stale device with dedicated key and historical readings
  const offlineKey = await bindCollector(env, { device_id: 'stale-pi', note: '旧测试' });
  sqlite.prepare('INSERT INTO pilot_gateway_status(device_id, reported_at, received_at, payload) VALUES(?, ?, ?, ?)').run(
    'stale-pi',
    now - 200_000,
    now - 200_000,
    JSON.stringify({ connection: 'offline', state: 'unknown', pending: 4, mode: 'pi-hotspot' }),
  );
  sqlite.prepare("INSERT INTO readings_v2(device_id, timestamp, session_id, power, quality) VALUES('stale-pi', ?, 's-old', 42, 'calibrated')").run(
    now - 200_000,
  );

  queries.length = 0;
  const inv = await listCollectorKeys(env);
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);
  assert.equal(inv.legacy_key_configured, true);
  assert.deepEqual(inv.summary, {
    total_devices: 4,
    online_meters: 2,
    collecting_meters: 2,
    registered_devices: 3,
    pilot_bound_devices: 1,
    dedicated_keys: 2,
    legacy_key_configured: true,
  });

  // Sort order: online first (washer-live [pilot_bound] before unkeyed-meter), then offline (placed-plug vs stale-pi by last_upload_at desc)
  assert.deepEqual(
    inv.devices.map((d) => d.device_id),
    ['washer-live', 'unkeyed-meter', 'stale-pi', 'placed-plug'],
  );

  const unkeyed = inv.devices.find((d) => d.device_id === 'unkeyed-meter');
  assert.equal(unkeyed.registered, false);
  assert.equal(unkeyed.key_count, 0);
  assert.equal(unkeyed.unkeyed_active, true);
  assert.equal(unkeyed.gateway_online, true);
  assert.equal(unkeyed.collecting, true);
  assert.equal(unkeyed.power, 88.2);

  const placed = inv.devices.find((d) => d.device_id === 'placed-plug');
  assert.equal(placed.registered, true);
  assert.equal(placed.floor_number, 3);
  assert.equal(placed.gateway_online, false);

  const washer = inv.devices.find((d) => d.device_id === 'washer-live');
  assert.equal(washer.pilot_bound, true);
  assert.equal(washer.pilot_name, '二号洗衣机');
  assert.equal(washer.key_count, 1);
  assert.deepEqual(washer.key_hints, [washerKey.key_hint]);
  assert.equal(washer.pending, 2);
  assert.equal(washer.mode, 'socket-wifi');

  // Rename unified across devices_v21 and washer_pilots
  const renamed = await saveCollectorDevice(env, { device_id: 'washer-live', name: '二号洗衣机（改名）' });
  assert.equal(renamed.pilot_updated, true);
  const devRow = sqlite.prepare('SELECT name FROM devices_v21 WHERE id=?').get('washer-live');
  assert.equal(devRow.name, '二号洗衣机（改名）');
  const bindings = await readBindings(db);
  assert.equal(bindings.find((b) => b.device_id === 'washer-live').name, '二号洗衣机（改名）');

  // deleteCollectorDevice refuses pilot-bound and online devices
  await assert.rejects(deleteCollectorDevice(env, { device_id: 'washer-live' }), /请先解绑洗衣机看板/);
  await assert.rejects(deleteCollectorDevice(env, { device_id: 'unkeyed-meter' }), /正在在线上传/);
  await assert.rejects(deleteCollectorDevice(env, { device_id: 'stale-pi', revoke_keys: false }), /仍有未吊销/);

  // deleteCollectorDevice cleans up offline stale-pi + keys + live/gw snapshot while preserving readings_v2
  const deleted = await deleteCollectorDevice(env, { device_id: 'stale-pi' });
  assert.deepEqual(deleted, { ok: true, device_id: 'stale-pi', revoked_keys: 1, cleared_live: true });
  assert.equal(await collectorAuthorized(env, `Bearer ${offlineKey.key}`, 'stale-pi'), false);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM readings_v2 WHERE device_id='stale-pi'").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM devices_v21 WHERE id='stale-pi'").get().n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM pilot_gateway_status WHERE device_id='stale-pi'").get().n, 0);

  // HTTP permission check: unauthenticated or non-owner cannot access /api/collector/devices
  const unauthRes = await workerApp.fetch(
    new Request('https://example.com/api/collector/devices', {
      method: 'POST',
      headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: 'placed-plug', name: 'x' }),
    }),
    env,
  );
  assert.equal(unauthRes.status, 401);
});

test('ingest skips capture_jobs_v2 when signal is empty and keeps pilotCache warm while refreshing public live=1', async (t) => {
  clearPilotCache();
  clearIndexCaches();
  const { db, queries } = createD1(t);
  const env = { DB: db, APP_NAME: '绿电实验室', ASSETS: { fetch: async () => new Response('ok') } };
  const now = Date.now();
  const today = dayKey(now);

  const cred = await bindCollector(env, { device_id: 'washer-ingest' });
  await bindPilot(db, { device_id: 'washer-ingest', name: '上传测试机' });

  const upload = async (ts, power) =>
    workerApp.fetch(
      new Request('https://example.com/api/ingest', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_id: 'washer-ingest',
          profile: 'adc-shape-v1|socket128|client|192.168.1.2|8266|6400|128',
          readings: [{ device_id: 'washer-ingest', timestamp: ts, session_id: 's-ing', power_w: power, quality: 'calibrated' }],
          windows: [],
        }),
      }),
      env,
    );

  // First upload populates live_v2 and readings_v2; windows=[] must NOT query capture_jobs_v2
  queries.length = 0;
  const r1 = await upload(now - 5000, 120);
  assert.equal(r1.status, 200);
  assert.equal(queries.some((sql) => sql.includes('capture_jobs_v2')), false);

  // Public full GET /api/pilot populates both publicPilotCache and pilotCache
  const p1 = await (await workerApp.fetch(new Request(`https://example.com/api/pilot?date=${today}`), env)).json();
  assert.equal(p1.live.power, 120);

  // Public live=1 hits publicPilotCache (0 D1 queries)
  const l1 = await (await workerApp.fetch(new Request(`https://example.com/api/pilot?date=${today}&live=1`), env)).json();
  assert.equal(l1.live.power, 120);
  queries.length = 0;
  const l2 = await (await workerApp.fetch(new Request(`https://example.com/api/pilot?date=${today}&live=1`), env)).json();
  assert.equal(l2.live.power, 120);
  assert.equal(queries.length, 0);

  // Second upload updates live_v2 -> public live=1 refreshes, while pilotCache readings_v2 stays cached!
  const r2 = await upload(now - 1000, 360);
  assert.equal(r2.status, 200);

  queries.length = 0;
  const l3 = await (await workerApp.fetch(new Request(`https://example.com/api/pilot?date=${today}&live=1`), env)).json();
  assert.equal(l3.live.power, 360);
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);

  // Full public GET /api/pilot after ingest serves fresh live power without re-scanning readings_v2!
  queries.length = 0;
  const p2 = await (await workerApp.fetch(new Request(`https://example.com/api/pilot?date=${today}`), env)).json();
  assert.equal(p2.live.power, 360);
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);
});

test('analytics uses single readings_v2 scan, caches results, and matches original SQL cte() parity across edge cases', async (t) => {
  clearAnalyticsCache();
  const { db, sqlite, queries } = createD1(t);
  const env = { DB: db, APP_NAME: '绿电实验室' };
  const now = Date.now();

  // Setup floors, devices (appliance + floor), historical placement reassignment, and appliances
  sqlite.prepare("INSERT INTO floors_v21(id, number, created_at) VALUES('f1', 1, ?)").run(now);
  sqlite.prepare("INSERT INTO floors_v21(id, number, created_at) VALUES('f2', 2, ?)").run(now);
  sqlite.prepare("INSERT INTO devices_v21(id, name, kind, created_at) VALUES('plug-1', '插座1', 'appliance', ?)").run(now);
  sqlite.prepare("INSERT INTO devices_v21(id, name, kind, created_at) VALUES('floor-1', '1层总表', 'floor', ?)").run(now);
  sqlite.prepare("INSERT INTO appliances_v2(id, name, rated_power, created_at) VALUES('app-a', '电水壶', 1500, ?)").run(new Date(now).toISOString());

  const day1Midnight = Date.parse('2026-04-10T00:00:00+08:00');
  const day2Midnight = Date.parse('2026-04-11T00:00:00+08:00');
  sqlite.prepare("INSERT INTO placements_v21(id, device_id, floor_id, valid_from, valid_to) VALUES('p1', 'plug-1', 'f1', ?, ?)").run(
    day1Midnight - 86_400_000,
    day2Midnight,
  );
  sqlite.prepare("INSERT INTO placements_v21(id, device_id, floor_id, valid_from, valid_to) VALUES('p2', 'plug-1', 'f2', ?, NULL)").run(
    day2Midnight,
  );
  sqlite.prepare("INSERT INTO placements_v21(id, device_id, floor_id, valid_from, valid_to) VALUES('p3', 'floor-1', 'f1', ?, NULL)").run(
    day1Midnight - 86_400_000,
  );

  const insertReading = sqlite.prepare(
    'INSERT INTO readings_v2(device_id, timestamp, session_id, power, energy, quality, appliance_id, state, state_source) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  // Boundary before start, midnight split across day1->day2, gap, counter reset, reference power, and label change
  insertReading.run('plug-1', day1Midnight - 20_000, 's1', 1200, null, 'reference', 'app-a', 'running', 'manual');
  insertReading.run('plug-1', day1Midnight + 20_000, 's1', 1200, null, 'reference', 'app-a', 'running', 'manual');
  insertReading.run('plug-1', day2Midnight - 20_000, 's1', 1000, null, 'reference', 'app-a', 'running', 'manual');
  insertReading.run('plug-1', day2Midnight + 20_000, 's1', 1400, null, 'reference', 'app-a', 'running', 'manual');
  // Same device, changed state/appliance
  insertReading.run('plug-1', day2Midnight + 50_000, 's1', 5, null, 'reference', null, 'standby', 'manual');
  // Gap (>60s) then calibrated energy readings + counter reset
  insertReading.run('plug-1', day2Midnight + 200_000, 's2', 600, 10.0, 'calibrated', 'app-a', 'running', 'manual');
  insertReading.run('plug-1', day2Midnight + 230_000, 's2', 600, 10.005, 'calibrated', 'app-a', 'running', 'manual');
  insertReading.run('plug-1', day2Midnight + 260_000, 's2', 600, 0.0, 'calibrated', 'app-a', 'running', 'manual');
  // Floor meter (must stay isolated from appliance level)
  insertReading.run('floor-1', day1Midnight + 3_600_000, 'sf1', 3000, 1.0, 'calibrated', null, 'unknown', 'unknown');
  insertReading.run('floor-1', day1Midnight + 3_660_000, 'sf1', 3000, 1.05, 'calibrated', null, 'unknown', 'unknown');

  async function legacySqlAnalytics(queryStr) {
    const p = new URLSearchParams(queryStr);
    const start = Date.parse('2026-04-10T00:00:00+08:00');
    const end = Date.parse('2026-04-12T00:00:00+08:00');
    const sql = cte(start, end, scopeSQL(p, 'ordered', true));
    const bucket = Math.max(60000, Math.ceil((end - start) / 60000000) * 60000);
    const daily = sqlite.prepare(sql + " SELECT date(a/1000,'unixepoch','+8 hours') AS date,SUM((b-a)*density) AS kwh,SUM((b-a)/1000.0) AS seconds,SUM(CASE WHEN pq='reference' THEN(b-a)*density ELSE 0 END)AS reference_kwh FROM segments GROUP BY date ORDER BY date").all();
    const apps = sqlite.prepare(sql + " SELECT COALESCE(aid,'unknown')AS id,SUM((b-a)*density)AS kwh,SUM((b-a)/1000.0)AS covered_seconds,SUM(CASE WHEN ps='running' THEN(b-a)/1000.0 ELSE 0 END)AS running_seconds,SUM(CASE WHEN pp>=1000 THEN(b-a)/1000.0 ELSE 0 END)AS high_seconds,SUM(CASE WHEN ps='unknown' THEN(b-a)/1000.0 ELSE 0 END)AS unknown_seconds,SUM(CASE WHEN ps IN('off','standby') THEN(b-a)*density ELSE 0 END)AS standby_kwh,SUM(CASE WHEN pq='reference' THEN(b-a)/1000.0 ELSE 0 END)AS reference_seconds,MAX(pp)AS peak FROM segments GROUP BY aid").all();
    const series = sqlite.prepare(`SELECT CAST(timestamp/${bucket} AS INTEGER)*${bucket} AS timestamp,AVG(power)AS power,MAX(power)AS peak FROM readings_v2 r WHERE timestamp>=? AND timestamp<? AND (${scopeSQL(p, 'r')}) GROUP BY CAST(timestamp/${bucket} AS INTEGER) ORDER BY timestamp`).all(start, end);
    const quality = sqlite.prepare(sql + ` SELECT COUNT(*) AS records,SUM(CASE WHEN timestamp-prev>60000 OR session_id!=prev_session OR quality!=pq THEN 1 ELSE 0 END)AS gaps,SUM(CASE WHEN energy<pe THEN 1 ELSE 0 END)AS resets FROM ordered WHERE timestamp>=${start} AND timestamp<${end} AND (${scopeSQL(p)})`).get();
    const locations = sqlite.prepare(sql + " SELECT rr.id,printf('第 %d 层',rr.number)AS name,SUM((seg.b-seg.a)*seg.density)AS kwh,SUM((seg.b-seg.a)/1000.0)AS seconds FROM segments seg JOIN placements_v21 p ON p.device_id=seg.device_id AND p.valid_from<=seg.prev AND COALESCE(p.valid_to,9223372036854775807)>=seg.timestamp JOIN floors_v21 rr ON rr.id=p.floor_id GROUP BY rr.id ORDER BY kwh DESC").all();
    return { daily, apps, series, quality, locations };
  }

  for (const qs of [
    'from=2026-04-10&to=2026-04-11',
    'from=2026-04-10&to=2026-04-11&level=appliance&floor=f1',
    'from=2026-04-10&to=2026-04-11&level=appliance&floor=f2',
    'from=2026-04-10&to=2026-04-11&level=floor&floor=f1',
    'from=2026-04-10&to=2026-04-11&level=floor&floor=f2',
  ]) {
    queries.length = 0;
    const res = await analytics(new Request('https://example.com/api/analytics?' + qs), env);
    const readingQueries = queries.filter((q) => q.includes('readings_v2'));
    assert.equal(readingQueries.length, 1, `expected single readings_v2 scan for ${qs}, got ${readingQueries.length}`);

    const actual = await res.json();
    const expected = await legacySqlAnalytics(qs);

    assert.equal(actual.records, expected.quality.records, qs + ' records');
    assert.equal(actual.gaps, expected.quality.gaps, qs + ' gaps');
    assert.equal(actual.resets, expected.quality.resets, qs + ' resets');
    assert.equal(actual.daily.length, expected.daily.length, qs + ' daily.length');
    for (let i = 0; i < actual.daily.length; i++) {
      assert.equal(actual.daily[i].date, expected.daily[i].date);
      assert.ok(Math.abs(actual.daily[i].kwh - expected.daily[i].kwh) < 1e-12);
      assert.ok(Math.abs(actual.daily[i].seconds - expected.daily[i].seconds) < 1e-12);
      assert.ok(Math.abs(actual.daily[i].reference_kwh - expected.daily[i].reference_kwh) < 1e-12);
    }
    assert.equal(actual.series.length, expected.series.length, qs + ' series.length');
    for (let i = 0; i < actual.series.length; i++) {
      assert.equal(actual.series[i].timestamp, expected.series[i].timestamp);
      assert.ok(Math.abs(actual.series[i].power - expected.series[i].power) < 1e-12);
      assert.equal(actual.series[i].peak, expected.series[i].peak);
    }
    assert.equal(actual.locations.length, expected.locations.length, qs + ' locations.length');
    for (let i = 0; i < actual.locations.length; i++) {
      assert.equal(actual.locations[i].id, expected.locations[i].id);
      assert.ok(Math.abs(actual.locations[i].kwh - expected.locations[i].kwh) < 1e-12);
      assert.ok(Math.abs(actual.locations[i].seconds - expected.locations[i].seconds) < 1e-12);
    }
    const actualById = new Map(actual.appliances.map((a) => [a.id, a]));
    assert.equal(actualById.size, expected.apps.length, qs + ' appliances.length');
    for (const expApp of expected.apps) {
      const gotApp = actualById.get(expApp.id);
      assert.ok(gotApp, qs + ' missing app ' + expApp.id);
      assert.ok(Math.abs(gotApp.kwh - expApp.kwh) < 1e-12);
      assert.ok(Math.abs(gotApp.covered_seconds - expApp.covered_seconds) < 1e-12);
      assert.ok(Math.abs(gotApp.running_seconds - expApp.running_seconds) < 1e-12);
      assert.ok(Math.abs(gotApp.high_seconds - expApp.high_seconds) < 1e-12);
      assert.ok(Math.abs(gotApp.unknown_seconds - expApp.unknown_seconds) < 1e-12);
      assert.ok(Math.abs(gotApp.standby_kwh - expApp.standby_kwh) < 1e-12);
      assert.ok(Math.abs(gotApp.reference_seconds - expApp.reference_seconds) < 1e-12);
      assert.equal(gotApp.peak, expApp.peak);
    }

    // Second identical call hits analyticsCache (0 D1 queries)
    queries.length = 0;
    const cachedRes = await analytics(new Request('https://example.com/api/analytics?' + qs), env);
    assert.equal(queries.length, 0);
    assert.deepEqual(await cachedRes.json(), actual);
  }
});

test('new simulator uploads are isolated from actual energy, training, and other meter IDs', async (t) => {
  const { db, sqlite } = createD1(t);
  const env = { DB: db, APP_NAME: '测试', ASSETS: {fetch: async()=>new Response('ok')} };
  const id = 'gml-sim-lab';
  const real = 'physical-meter';
  const simKey = await bindCollector(env, {device_id:id});
  const meterKey = await bindCollector(env, {device_id:real});
  await bindPilot(db,{device_id:id,name:'测试机'});
  await bindPilot(db,{device_id:real,name:'实体机'});
  const post = async (path, body, key=simKey.key) => workerApp.fetch(new Request('https://example.com/api/'+path,{
    method:'POST', headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body),
  }),env);
  const now=Date.now()-5000;
  const day=dayKey(now);
  const profile='adc-shape-v1|socket128|client|192.168.1.2|8266|6400|128';
  const session_id=crypto.randomUUID();
  const meter={device_id:real,profile,readings:[now-1000,now].map(timestamp=>({
    device_id:real,timestamp,session_id,source:'pi_socket128_NOT_identity_verified',quality:'reference',estimated_power_w:360,
  }))};
  assert.equal((await post('ingest',meter,meterKey.key)).status,200);
  const saved = () => sqlite.prepare('SELECT * FROM readings_v2 WHERE device_id=? ORDER BY timestamp').all(real);
  const before=saved();
  const totals = async () => {
    clearAnalyticsCache(db);
    return (await analytics(new Request('https://example.com/api/analytics?from='+day+'&to='+day),env)).json();
  };
  const initial=await totals();
  const upload={device_id:id,profile:'greenpower-simulator-v1',data_source:'simulator',
    readings:[now-1000,now].map(timestamp=>({device_id:id,timestamp,session_id:'gml-sim-pc-test',estimated_power_w:900,quality:'reference'}))};
  const sync={device_id:id,data_source:'simulator',reported_at_ms:now,status:{
    connection:'receiving',mode:'pi-hotspot',relay:'on',state:'running',collected_at_ms:now,pending:0,
  },events:[]};
  assert.equal((await post('pilot/sync',sync)).status,409);
  assert.equal((await post('ingest',upload,meterKey.key)).status,401);
  assert.equal((await post('ingest',{...upload,device_id:real,readings:upload.readings.map(r=>({...r,device_id:real}))},meterKey.key)).status,400);
  assert.equal((await post('pilot/sync',{...sync,device_id:real},meterKey.key)).status,400);
  assert.equal((await post('ingest',{...upload,readings:upload.readings.map(r=>({...r,power_w:900,quality:'calibrated'}))})).status,400);
  assert.equal((await post('ingest',upload)).status,200);
  assert.equal((await (await post('ingest',upload)).json()).duplicates,2);
  assert.equal((await post('pilot/sync',sync)).status,200);
  const pilot=await readPilot(db,new URLSearchParams({device:id,date:day}));
  assert.equal(pilot.data_source,'simulator');
  assert.equal(pilot.relay,'unknown');
  assert.equal(pilot.stats.simulation,'only');
  assert.ok(pilot.chart.points.length && pilot.chart.points.every(p=>p.simulated));
  assert.equal(pilot.devices.find(d=>d.device_id===real).data_source,'meter');
  assert.equal((await listCollectorKeys(env)).devices.find(d=>d.device_id===id).data_source,'simulator');
  const after=await totals();
  assert.equal(after.live[0].device_id,real);
  assert.equal((await post('ingest',{...meter,device_id:id,readings:meter.readings.map(r=>({...r,device_id:id}))})).status,409);
  assert.equal(after.excluded_simulator_records, dayKey(now-1000)===day?2:1);
  for(const key of ['kwh','peak','series','daily','records','locations']) assert.deepEqual(after[key],initial[key]);
  assert.deepEqual(saved(),before);
});

test('legacy PC, poll and seed sessions retain historical values with clear source labels', async (t) => {
  const { db, sqlite }=createD1(t);
  const { readingSource }=await import('../../lib/meter-source.mjs');
  for(const session_id of ['pc-sim-8ae37602','poll-washer-02-r18','poll-washer-01-9dce75','seed-washer-03-12']) {
    assert.equal(readingSource({session_id,quality:'calibrated'}),'simulator');
  }
  assert.equal(readingSource({session_id:'meter-counter',quality:'calibrated'}),'unknown');
  const id='washer-02';
  await bindPilot(db,{device_id:id,name:'旧记录'});
  const ts = Date.parse('2026-03-12T10:00:00+08:00');
  const insert=sqlite.prepare("INSERT INTO readings_v2(device_id,timestamp,session_id,power,quality) VALUES(?,?,?,?, 'calibrated')");
  for(const [i,s] of ['pc-sim-8ae37602','pc-sim-8ae37602','old','old'].entries()) insert.run(id,ts+i*1000,s,360);
  const report=await readPilot(db,new URLSearchParams({device:id,date:'2026-03-12'}));
  assert.equal(report.stats.simulation,'mixed');
  assert.equal(report.stats.covered_seconds,2);
  assert.ok(Math.abs(report.stats.kwh-0.0002)<1e-12);
  assert.deepEqual(report.chart.points.map(r=>r.simulated),[true,false]);
  const rows=sqlite.prepare('SELECT quality FROM readings_v2').all();
  assert.equal(rows.filter(r=>r.quality==='calibrated').length,4);
});

test('simulation defaults to offline, rejects unsafe upload destinations and protects hardware IDs', async () => {
  const { simulationClient } = await import('../../scripts/simulator-client.mjs');
  const local='http://127.0.0.1:8795';
  assert.equal(simulationClient(local,[]).preview,true);
  assert.equal(simulationClient('',[]).preview,true);
  assert.throws(()=>simulationClient('',['--upload']),/指定测试站地址/);
  const preview=simulationClient(local,['--dry-run','--upload']);
  await assert.rejects(preview.send('/api/ingest','',{}),/禁止上传/);
  assert.throws(()=>simulationClient('http://example.com',['--upload']),/HTTPS/);
  const client=simulationClient(local,['--upload']);
  assert.throws(()=>client.validateDevice('washer-01'),/独立设备编号/);
  client.validateDevice('gml-sim-pc');
});
