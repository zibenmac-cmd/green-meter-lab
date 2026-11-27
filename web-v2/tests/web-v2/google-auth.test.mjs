import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { authRoute, authorized } from '../../worker/auth.ts';

const origin = 'https://greenpower.test';
const clientId = 'fixture.apps.googleusercontent.com';
const member = 'maintainer@gmail.com';
const { privateKey, publicKey } = await generateKeyPair('RS256',{extractable:true});
const jwk = {...await exportJWK(publicKey),kid:'fixture',alg:'RS256',use:'sig'};

function database(t) {
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  sqlite.exec(`
    CREATE TABLE settings_v2(id TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE login_attempts_v2(id TEXT PRIMARY KEY,attempts INTEGER NOT NULL,expires_at INTEGER NOT NULL);
  `);
  return {
    prepare(sql) {
      const statement=sqlite.prepare(sql);
      return {bind(...args) {
        return {first:async()=>statement.get(...args) ?? null,run:()=>statement.run(...args)};
      }};
    },
    async batch(statements) { statements.forEach(statement=>statement.run()); },
  };
}
const request=(path,method='GET',cookie)=>new Request(origin+path,{method,headers:cookie?{cookie}:{}});
const call=(env,path,data={},cookie,method='POST')=>authRoute(
  request(path,method,cookie),env,path.split('?')[0],async()=>data,
);
const firstCookie=response=>response.headers.getSetCookie()[0].split(';')[0];
const credential=(claims)=>new SignJWT({
  email:member,email_verified:true,nonce:'fixture', ...claims,
}).setProtectedHeader({alg:'RS256',kid:'fixture'}).setIssuer('https://accounts.google.com')
  .setAudience(clientId).setSubject('google-subject-fixture').setIssuedAt().setExpirationTime('5m').sign(privateKey);

test('Google-only mode permits authorised Google accounts, consumes the challenge and revokes access when removed', async t=>{
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(String(url),'https://www.googleapis.com/oauth2/v3/certs');
    return Response.json({keys:[jwk]});
  });
  const env={DB:database(t),SESSION_SECRET:'local-fixture-session',
    ADMIN_KEY:'legacy-fixture',GOOGLE_AUTH_MODE:'google',GOOGLE_CLIENT_ID:clientId,GOOGLE_ADMIN_EMAILS:member};
  assert.equal((await call(env,'/api/auth/login',{key:env.ADMIN_KEY})).status,403);
  const started=await call(env,'/api/auth/google/start');
  const challengeCookie=firstCookie(started);
  const {nonce}=await started.json();
  const complete=async claims=>call(env,'/api/auth/google/complete',{credential:await credential(claims)},challengeCookie);
  assert.equal((await complete({nonce,email:'other@gmail.com'})).status,403);
  assert.equal((await complete({nonce,email_verified:false})).status,403);
  assert.equal((await complete({nonce:'wrong'})).status,401);
  const result=await complete({nonce});
  assert.equal(result.status,200);
  const cookie=firstCookie(result);
  assert.equal(await authorized(request('/api/pilot','GET',cookie),env),true);
  assert.equal(await authorized(request('/api/pilot','GET',cookie),{...env,GOOGLE_AUTH_MODE:'preview'}),true);
  assert.equal((await complete({nonce})).status,401);
  assert.equal(await authorized(request('/api/pilot','GET',cookie),{...env,GOOGLE_ADMIN_EMAILS:'other@gmail.com'}),false);
});

test('existing password sessions are supported until Google mode is deliberately activated', async t=>{
  const env={DB:database(t),SESSION_SECRET:'local-fixture-session',ADMIN_KEY:'legacy-fixture'};
  const login=await call(env,'/api/auth/login',{key:env.ADMIN_KEY});
  assert.equal(login.status,200);
  const cookie=firstCookie(login);
  assert.equal(await authorized(request('/api/pilot','GET',cookie),env),true);
  const google={...env,GOOGLE_AUTH_MODE:'google',GOOGLE_CLIENT_ID:clientId,GOOGLE_ADMIN_EMAILS:member};
  assert.equal(await authorized(request('/api/pilot','GET',cookie),google),false);
  const sessionStatus=await(await call(google,'/api/auth/status',{},undefined,'GET')).json();
  assert.deepEqual(sessionStatus,{provider:'google',configured:true,authenticated:false});
  const preview={...google,GOOGLE_AUTH_MODE:'preview'};
  const normal=await(await call(preview,'/api/auth/status',{},cookie,'GET')).json();
  const testing=await(await call(preview,'/api/auth/status?preview=google',{},cookie,'GET')).json();
  assert.deepEqual(normal,{provider:'password',configured:true,authenticated:true});
  assert.deepEqual(testing,{provider:'google',configured:true,authenticated:false});
});
