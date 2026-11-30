import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { authRoute, authorized, readEditors, saveEditors, sessionInfo } from '../../worker/auth.ts';

const origin = 'https://greenpower.test';
const clientId = 'fixture.apps.googleusercontent.com';
const ownerEmail = 'owner@gmail.com';
const editorEmail = 'helper@gmail.com';
const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: 'fixture-roles', alg: 'RS256', use: 'sig' };

function createD1(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const file of [
    '0001_energy.sql',
    '0002_campus.sql',
    '0003_washer_pilot.sql',
    '0004_pilot_audit.sql',
  ]) {
    sqlite.exec(readFileSync(new URL('../../migrations/' + file, import.meta.url), 'utf8'));
  }
  const wrap = (sql, args = []) => {
    const stmt = sqlite.prepare(sql);
    return {
      first: async () => (stmt.get(...args) ?? null),
      all: async () => ({ results: stmt.all(...args) }),
      run: async () => stmt.run(...args),
      _exec: () => stmt.run(...args),
    };
  };
  return {
    prepare(sql) {
      return {
        bind(...args) { return wrap(sql, args); },
        ...wrap(sql, []),
      };
    },
    async batch(statements) {
      return statements.map(s => s._exec());
    },
  };
}

const request = (path, method = 'GET', cookie) =>
  new Request(origin + path, { method, headers: cookie ? { cookie } : {} });
const callAuth = (env, path, data = {}, cookie, method = 'POST') =>
  authRoute(request(path, method, cookie), env, path.split('?')[0], async () => data);
const firstCookie = response => response.headers.getSetCookie()[0].split(';')[0];
const signCredential = claims =>
  new SignJWT({ email: ownerEmail, email_verified: true, nonce: 'fixture', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture-roles' })
    .setIssuer('https://accounts.google.com')
    .setAudience(clientId)
    .setSubject('sub-' + (claims.email ?? ownerEmail))
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);

test('readEditors and saveEditors normalize, deduplicate, and validate emails', async t => {
  const db = createD1(t);
  assert.deepEqual(await readEditors(db), []);
  const saved = await saveEditors(db, [' Helper@Gmail.com ', 'helper@gmail.com', 'lab.ta@um.edu.mo']);
  assert.deepEqual(saved, ['helper@gmail.com', 'lab.ta@um.edu.mo']);
  assert.deepEqual(await readEditors(db), ['helper@gmail.com', 'lab.ta@um.edu.mo']);
  await assert.rejects(() => saveEditors(db, ['not-an-email']), /邮箱格式无效/);
  await assert.rejects(() => saveEditors(db, 'helper@gmail.com'), /成员列表格式无效/);
  const tooMany = Array.from({ length: 51 }, (_, i) => `user${i}@gmail.com`);
  await assert.rejects(() => saveEditors(db, tooMany), /最多添加 50 位/);
});

test('two-tier Google auth distinguishes owner and D1 editor, and immediately revokes removed editors', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(String(url), 'https://www.googleapis.com/oauth2/v3/certs');
    return Response.json({ keys: [jwk] });
  });
  const db = createD1(t);
  const env = {
    DB: db,
    SESSION_SECRET: 'local-fixture-session',
    GOOGLE_AUTH_MODE: 'google',
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_ADMIN_EMAILS: ownerEmail,
  };

  async function loginAs(email) {
    const started = await callAuth(env, '/api/auth/google/start');
    const challengeCookie = firstCookie(started);
    const { nonce } = await started.json();
    const res = await callAuth(
      env,
      '/api/auth/google/complete',
      { credential: await signCredential({ nonce, email }) },
      challengeCookie,
    );
    return res;
  }

  // Before being added, editorEmail is rejected with 403
  assert.equal((await loginAs(editorEmail)).status, 403);

  // Owner logs in and receives role 'owner'
  const ownerRes = await loginAs(ownerEmail);
  assert.equal(ownerRes.status, 200);
  const ownerCookie = firstCookie(ownerRes);
  assert.deepEqual(
    await sessionInfo(request('/api/pilot', 'GET', ownerCookie), env),
    { authenticated: true, role: 'owner', email: ownerEmail },
  );

  // Add editorEmail to D1 settings_v2['pilot_editors']
  await saveEditors(db, [editorEmail]);
  const editorRes = await loginAs(editorEmail);
  assert.equal(editorRes.status, 200);
  const editorCookie = firstCookie(editorRes);
  assert.deepEqual(
    await sessionInfo(request('/api/pilot', 'GET', editorCookie), env),
    { authenticated: true, role: 'editor', email: editorEmail },
  );
  assert.equal(await authorized(request('/api/pilot', 'GET', editorCookie), env), true);

  // Removing editorEmail immediately invalidates the existing session cookie
  await saveEditors(db, []);
  assert.deepEqual(
    await sessionInfo(request('/api/pilot', 'GET', editorCookie), env),
    { authenticated: false, role: null, email: null },
  );
  assert.equal(await authorized(request('/api/pilot', 'GET', editorCookie), env), false);

  // Owner session remains unaffected
  assert.deepEqual(
    await sessionInfo(request('/api/pilot', 'GET', ownerCookie), env),
    { authenticated: true, role: 'owner', email: ownerEmail },
  );
});

test('0004_pilot_audit migration adds updated_by columns to pilot_wash_cycles and pilot_phase_marks', async t => {
  const db = createD1(t);
  const now = Date.now();
  await db.prepare(
    'INSERT INTO pilot_wash_cycles(device_id,id,started_at,ended_at,outcome,event_at,source,program,updated_by) VALUES(?,?,?,?,?,?,?,?,?)',
  ).bind('washer-01', 'cyc-1', now - 60000, now, 'complete', now, 'manual', 'quick', editorEmail).run();
  await db.prepare(
    'INSERT INTO pilot_phase_marks(device_id,cycle_id,timestamp,phase,updated_by) VALUES(?,?,?,?,?)',
  ).bind('washer-01', 'cyc-1', now - 30000, 'spin', editorEmail).run();

  const cycle = await db.prepare('SELECT id, program, updated_by FROM pilot_wash_cycles WHERE device_id=? AND id=?')
    .bind('washer-01', 'cyc-1').first();
  const mark = await db.prepare('SELECT cycle_id, phase, updated_by FROM pilot_phase_marks WHERE device_id=? AND cycle_id=?')
    .bind('washer-01', 'cyc-1').first();
  assert.deepEqual({ ...cycle }, { id: 'cyc-1', program: 'quick', updated_by: editorEmail });
  assert.deepEqual({ ...mark }, { cycle_id: 'cyc-1', phase: 'spin', updated_by: editorEmail });
});
