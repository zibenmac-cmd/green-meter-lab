import { createRemoteJWKSet, jwtVerify } from 'jose';

export interface AuthEnv {
  DB: D1Database;
  ADMIN_KEY?: string;
  SESSION_SECRET?: string;
  GOOGLE_AUTH_MODE?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_ADMIN_EMAILS?: string;
}

const SESSION_SECONDS = 8 * 60 * 60;
const CHALLENGE_SECONDS = 5 * 60;
const CHALLENGE_PREFIX = 'google-login:';
export const EDITORS_SETTING_ID = 'pilot_editors';
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const encoder = new TextEncoder();
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
  timeoutDuration: 5000,
  cooldownDuration: 5000,
});
type GoogleIdentity = { sub: string; email: string };
export type SessionRole = 'owner' | 'editor';
export type SessionInfo = { authenticated: boolean; role: SessionRole | null; email: string | null };

export async function readEditors(db: D1Database): Promise<string[]> {
  try {
    const row = await db.prepare('SELECT value FROM settings_v2 WHERE id=?').bind(EDITORS_SETTING_ID).first<{value: string}>();
    if (!row) return [];
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((x): x is string => typeof x === 'string').map(x => x.trim().toLowerCase()).filter(x => EMAIL_RE.test(x)))];
  } catch {
    return [];
  }
}

export async function saveEditors(db: D1Database, input: unknown): Promise<string[]> {
  if (!Array.isArray(input)) throw Error('成员列表格式无效');
  const cleaned = [...new Set(input.map(item => {
    if (typeof item !== 'string') throw Error('邮箱格式无效');
    const email = item.trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 120) throw Error(`邮箱格式无效：${item}`);
    return email;
  }))];
  if (cleaned.length > 50) throw Error('最多添加 50 位协作成员');
  await db.prepare('INSERT INTO settings_v2(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
    .bind(EDITORS_SETTING_ID, JSON.stringify(cleaned)).run();
  return cleaned;
}

export const sha = async (value: string) => Array.from(
  new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(value))),
  byte=>byte.toString(16).padStart(2,'0'),
).join('');

function base64(value: Uint8Array) {
  return btoa(String.fromCharCode(...value)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}

function fromBase64(value: string) {
  return Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')),char=>char.charCodeAt(0));
}

function cookieValue(req: Request, name: string) {
  return (req.headers.get('cookie') ?? '').split(';').map(value=>value.trim())
    .find(value=>value.startsWith(name+'='))?.slice(name.length+1);
}

function cookieHeader(name: string, value: string, maxAge: number) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function reply(data: object, status=200, cookies: string[] = []) {
  const headers = new Headers({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  cookies.forEach(cookie=>headers.append('Set-Cookie',cookie));
  return Response.json(data,{status,headers});
}

function settings(env: AuthEnv) {
  const googleOnly = env.GOOGLE_AUTH_MODE === 'google';
  const googlePreview = env.GOOGLE_AUTH_MODE === 'preview';
  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? '';
  const members = new Set((env.GOOGLE_ADMIN_EMAILS ?? '').toLowerCase().split(/[\s,;]+/).filter(Boolean));
  const googleConfigured = !!env.SESSION_SECRET && /^[A-Za-z0-9_.-]+\.apps\.googleusercontent\.com$/.test(clientId) &&
    members.size > 0 && [...members].every(email=>/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email));
  return {
    googleOnly, googlePreview, clientId, members, googleConfigured,
    passwordConfigured: Boolean(env.SESSION_SECRET && env.ADMIN_KEY),
  };
}

async function hmac(secret: string) {
  return crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}

async function session(secret: string, identity?: GoogleIdentity) {
  const value = base64(encoder.encode(JSON.stringify({
    exp:Date.now()+SESSION_SECONDS*1000, nonce:crypto.randomUUID(),
    ...(identity ? {google:identity} : {}),
  })));
  const signature=new Uint8Array(await crypto.subtle.sign('HMAC',await hmac(secret),encoder.encode(value)));
  return cookieHeader('gml_session',value+'.'+base64(signature),SESSION_SECONDS);
}

export async function sessionInfo(req: Request, env: AuthEnv, googleRequired=false): Promise<SessionInfo> {
  const none: SessionInfo = { authenticated: false, role: null, email: null };
  const config = settings(env);
  if (!env.SESSION_SECRET) return none;
  const value = cookieValue(req,'gml_session');
  if (!value || value.length>4096 || !/^[\w-]+\.[\w-]+$/.test(value)) return none;
  try {
    const [payload,signature] = value.split('.');
    const valid = await crypto.subtle.verify('HMAC',await hmac(env.SESSION_SECRET),fromBase64(signature),encoder.encode(payload));
    if (!valid) return none;
    const claim = JSON.parse(new TextDecoder().decode(fromBase64(payload)));
    if (!(typeof claim.exp==='number' && claim.exp>Date.now())) return none;
    if (!claim.google) {
      return !googleRequired && !config.googleOnly && config.passwordConfigured
        ? { authenticated: true, role: 'owner', email: null }
        : none;
    }
    if (!(config.googleOnly || config.googlePreview) || !config.googleConfigured || typeof claim.google.sub!=='string') {
      return none;
    }
    const email = typeof claim.google.email === 'string' ? claim.google.email.toLowerCase() : '';
    if (config.members.has(email)) return { authenticated: true, role: 'owner', email };
    const editors = await readEditors(env.DB);
    if (editors.includes(email)) return { authenticated: true, role: 'editor', email };
    return none;
  } catch {
    return none;
  }
}

export async function authorized(req: Request, env: AuthEnv, googleRequired=false) {
  return (await sessionInfo(req, env, googleRequired)).authenticated;
}

async function allowAttempt(req: Request, env: AuthEnv, prefix: string, windowMs: number, limit: number) {
  const now = Date.now();
  const id = await sha(prefix+':'+(req.headers.get('CF-Connecting-IP')||'local')+':'+Math.floor(now/windowMs));
  const attempt=await env.DB.prepare(
    'INSERT INTO login_attempts_v2(id,attempts,expires_at) VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET attempts=attempts+1 RETURNING attempts',
  ).bind(id,now+windowMs).first<{attempts:number}>();
  return (attempt?.attempts??0)<=limit;
}

export async function authRoute(req: Request, env: AuthEnv, path: string, body: () => Promise<any>) {
  const config=settings(env);
  if (path==='/api/auth/status' && req.method==='GET') {
    const useGoogle=config.googleOnly || (config.googlePreview && new URL(req.url).searchParams.get('preview')==='google');
    return reply({authenticated:await authorized(req,env,useGoogle),provider:useGoogle?'google':'password',
      configured:useGoogle?config.googleConfigured:config.passwordConfigured});
  }
  if (path==='/api/auth/logout' && req.method==='POST') {
    return reply({ok:true},200,[cookieHeader('gml_session','',0),cookieHeader('__Host-gml_google','',0)]);
  }
  if (path==='/api/auth/login' && req.method==='POST') {
    if (config.googleOnly) return reply({error:'请使用 Google 登录'},403);
    if (!config.passwordConfigured || !env.ADMIN_KEY || !env.SESSION_SECRET) return reply({error:'管理员登录尚未配置'},503);
    if (!await allowAttempt(req,env,'password',900_000,10)) return reply({error:'尝试次数较多，请 15 分钟后重试'},429);
    const input=await body();
    if (typeof input?.key!=='string' || await sha(input.key)!==await sha(env.ADMIN_KEY)) return reply({error:'访问口令不正确'},401);
    return reply({ok:true},200,[await session(env.SESSION_SECRET)]);
  }
  if (req.method!=='POST' || !['/api/auth/google/start','/api/auth/google/complete'].includes(path)) return null;
  if (!(config.googleOnly || config.googlePreview) || !config.googleConfigured || !env.SESSION_SECRET) {
    return reply({error:'Google 登录尚未配置'},503);
  }
  if (!await allowAttempt(req,env,'google',CHALLENGE_SECONDS*1000,50)) return reply({error:'尝试次数较多，请稍后重试'},429);
  if (path==='/api/auth/google/start') {
    const nonce=crypto.randomUUID();
    const browser=crypto.randomUUID();
    const id=CHALLENGE_PREFIX+await sha(browser);
    const time=Date.now();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings_v2 WHERE id>=? AND id<? AND CAST(json_extract(value,'$.exp') AS INTEGER) <= ?")
        .bind(CHALLENGE_PREFIX,'google-login;',time),
      env.DB.prepare('INSERT INTO settings_v2(id,value) VALUES(?,?)')
        .bind(id,JSON.stringify({nonce,exp:time+CHALLENGE_SECONDS*1000})),
    ]);
    return reply({client_id:config.clientId,nonce},200,[cookieHeader('__Host-gml_google',browser,CHALLENGE_SECONDS)]);
  }
  const browser=cookieValue(req,'__Host-gml_google');
  if (!browser || !/^[a-f0-9-]{36}$/.test(browser)) return reply({error:'登录已过期，请重新打开登录'},401);
  const id=CHALLENGE_PREFIX+await sha(browser);
  const candidate=await env.DB.prepare('SELECT value FROM settings_v2 WHERE id=?').bind(id).first<{value:string}>();
  const challenge=candidate?JSON.parse(candidate.value):null;
  if (!challenge || challenge.exp<=Date.now()) return reply({error:'登录已过期，请重新打开登录'},401);
  const input=await body();
  if (typeof input?.credential!=='string' || input.credential.length>8192) return reply({error:'Google 凭证无效，请重试'},401);
  let token;
  try {
    ({payload:token}=await jwtVerify(input.credential,googleKeys,{
      algorithms:['RS256'], issuer:['https://accounts.google.com','accounts.google.com'],
      audience:config.clientId, requiredClaims:['sub','iat','exp','email','nonce'],
      maxTokenAge:'10m', clockTolerance:30,
    }));
  } catch {
    return reply({error:'无法验证 Google 凭证，请重新登录'},401);
  }
  if (token.nonce!==challenge.nonce || token.aud!==config.clientId ||
      (token.azp!==undefined && token.azp!==config.clientId) || typeof token.sub!=='string') {
    return reply({error:'Google 登录与当前会话不匹配，请重新登录'},401);
  }
  const email=typeof token.email==='string'?token.email.toLowerCase():'';
  const authoritative=email.endsWith('@gmail.com') || (typeof token.hd==='string' && token.hd.length>0);
  const editors = await readEditors(env.DB);
  if (token.email_verified!==true || !authoritative || (!config.members.has(email) && !editors.includes(email))) {
    return reply({error:'此 Google 账号未获管理权限，请联系主管理员在后台添加授权邮箱'},403);
  }
  const consumed=await env.DB.prepare("DELETE FROM settings_v2 WHERE id=? AND value=? AND CAST(json_extract(value,'$.exp') AS INTEGER)>? RETURNING id")
    .bind(id,candidate!.value,Date.now()).first<{id:string}>();
  if (!consumed) return reply({error:'登录已过期或已使用，请重新登录'},401);
  return reply({ok:true},200,[
    await session(env.SESSION_SECRET,{sub:token.sub,email}),
    cookieHeader('__Host-gml_google','',0),
  ]);
}
