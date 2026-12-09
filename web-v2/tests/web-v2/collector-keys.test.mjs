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

const { bindCollector, collectorAuthorized, listCollectorKeys, revokeCollectorKey } =
  await import('../../worker/collector.ts');
const { campusRoute } = await import('../../worker/campus.ts');
const { bindPilot, clearPilotCache, editCycle, readPilot, syncPilot } =
  await import('../../worker/pilot.ts');
const { dayKey } = await import('../../lib/energy-v2.mjs');

function createD1(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const file of ['0001_energy.sql', '0002_campus.sql', '0003_washer_pilot.sql', '0004_pilot_audit.sql']) {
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

  // syncPilot invalidates cache for this device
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
  await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), true);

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
  assert.equal(afterEdit.list.length, 1);

  // Hit cache again, then invalidate via clearPilotCache
  queries.length = 0;
  await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), false);

  clearPilotCache('washer-cache');
  queries.length = 0;
  await readPilot(db, new URLSearchParams({ date: today, device: 'washer-cache' }));
  assert.equal(queries.some((sql) => sql.includes('readings_v2')), true);
});
