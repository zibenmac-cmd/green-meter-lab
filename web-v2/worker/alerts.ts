import { readBindings } from './pilot';
import { SIM_PROFILE } from '../lib/meter-source.mjs';

export const ALERT_CONFIG_ID = 'pilot_alert_config';
export const ALERT_STATE_ID = 'pilot_alert_state';
const CHECK_LOCK = 'pilot_alert_check_lock';

export type AlertConfig = {
  enabled: boolean;
  webhook_url: string;
  timeout_minutes: number;
};

export type AlertStateMap = Record<string, { offline_since: number; alerted_at: number }>;

const DEFAULT_CONFIG: AlertConfig = {
  enabled: false,
  webhook_url: '',
  timeout_minutes: 15,
};

function validateWebhookUrl(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw Error('Webhook 地址格式无效，请输入完整的 https:// 链接');
  }
  if (parsed.protocol !== 'https:') throw Error('Webhook 地址必须使用 https://');
  if (parsed.username || parsed.password || parsed.hash) throw Error('Webhook 地址不能包含登录信息或片段');
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  // Service callbacks use public HTTPS domains. Reject IP literals as well as local names.
  if (!host.includes('.') || /\.(local|localhost|internal|lan|home\.arpa)$/.test(host) ||
      /^[\d.]+$/.test(host) || host.startsWith('[')) {
    throw Error('Webhook 地址必须使用公开域名，不能指向内网或本机');
  }
  if (value.length > 500) throw Error('Webhook 地址过长');
  return value;
}

export async function readAlertConfig(db: D1Database): Promise<AlertConfig> {
  try {
    const row = await db.prepare('SELECT value FROM settings_v2 WHERE id=?').bind(ALERT_CONFIG_ID).first<{ value: string }>();
    if (!row) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(row.value);
    return {
      enabled: Boolean(parsed.enabled),
      webhook_url: typeof parsed.webhook_url === 'string' ? parsed.webhook_url : '',
      timeout_minutes: Number.isFinite(parsed.timeout_minutes)
        ? Math.max(5, Math.min(1440, Math.round(parsed.timeout_minutes)))
        : 15,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export async function saveAlertConfig(db: D1Database, input: any): Promise<AlertConfig> {
  const enabled = Boolean(input?.enabled);
  const webhook_url = validateWebhookUrl(input?.webhook_url === undefined
    ? (await readAlertConfig(db)).webhook_url : typeof input.webhook_url === 'string' ? input.webhook_url : '');
  const timeout = Number(input?.timeout_minutes ?? 15);
  if (!Number.isFinite(timeout) || timeout < 5 || timeout > 1440) {
    throw Error('离线提醒阈值需在 5 至 1440 分钟之间');
  }
  if (enabled && !webhook_url) throw Error('开启掉线提醒前请先填写 Webhook 地址');
  const config: AlertConfig = { enabled, webhook_url, timeout_minutes: Math.round(timeout) };
  await db.prepare('INSERT INTO settings_v2(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
    .bind(ALERT_CONFIG_ID, JSON.stringify(config)).run();
  return config;
}

export function publicAlertConfig({enabled, timeout_minutes, webhook_url}: AlertConfig) {
  return {enabled, timeout_minutes, has_webhook: Boolean(webhook_url)};
}

export async function readAlertState(db: D1Database): Promise<AlertStateMap> {
  try {
    const row = await db.prepare('SELECT value FROM settings_v2 WHERE id=?').bind(ALERT_STATE_ID).first<{ value: string }>();
    return Object.assign(Object.create(null), row ? JSON.parse(row.value) : {});
  } catch {
    return Object.create(null);
  }
}

async function saveAlertState(db: D1Database, state: AlertStateMap) {
  await db.prepare('INSERT INTO settings_v2(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
    .bind(ALERT_STATE_ID, JSON.stringify(state)).run();
}

export function formatWebhookPayload(url: string, title: string, text: string): Record<string, unknown> {
  const host = new URL(url).hostname.toLowerCase();
  const combined = `${title}\n${text}`;
  if (host.includes('qyapi.weixin.qq.com') || host.includes('oapi.dingtalk.com')) {
    return { msgtype: 'text', text: { content: combined } };
  }
  if (host.includes('open.feishu.cn') || host.includes('open.larksuite.com')) {
    return { msg_type: 'text', content: { text: combined } };
  }
  if (host.includes('discord.com') || host.includes('discordapp.com')) {
    return { content: `**${title}**\n${text}` };
  }
  if (host.includes('ftqq.com')) {
    return { title, desp: text };
  }
  return { title, text: combined, message: text };
}

export async function sendWebhook(url: string, title: string, text: string) {
  const validated = validateWebhookUrl(url);
  if (!validated) throw Error('请先填写有效的 Webhook 地址');
  const payload = formatWebhookPayload(validated, title, text);
  const res = await fetch(validated, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  }).catch(() => { throw Error('Webhook 连接失败，请检查地址和接收服务'); });
  if (!res.ok) {
    throw Error(`Webhook 推送失败（HTTP ${res.status}）`);
  }
}

export async function testAlertWebhook(db: D1Database, input?: any) {
  const saved = await readAlertConfig(db);
  const url = typeof input?.webhook_url === 'string' && input.webhook_url.trim()
    ? input.webhook_url.trim()
    : saved.webhook_url;
  const nowStr = new Date().toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
  await sendWebhook(
    url,
    '绿电实验室 · 掉线提醒测试',
    `测试通知发送成功（${nowStr}）。当已绑定的洗衣机超过设定时间未上报数据时，系统会自动推送离线与恢复通知。`,
  );
  return { ok: true };
}

export async function checkOfflineAlerts(db: D1Database, now = Date.now()) {
  const empty = { checked: 0, alerted: 0, recovered: 0 };
  const config = await readAlertConfig(db);
  if (!config.enabled || !config.webhook_url) return empty;
  const bindings = await readBindings(db);
  const lock = JSON.stringify({ token: crypto.randomUUID(), expires: now + 300_000 });
  const claim = await db.prepare(`INSERT INTO settings_v2(id,value) VALUES(?,?)
    ON CONFLICT(id) DO UPDATE SET value=excluded.value WHERE json_extract(settings_v2.value,'$.expires')<=?`)
    .bind(CHECK_LOCK, lock, now).run();
  if (!claim.meta.changes) return empty;
  try {
    const state = await readAlertState(db);
    const bound = new Set(bindings.map(b => b.device_id));
    const removed = Object.keys(state).filter(id => !bound.has(id));
    if (removed.length) {
      removed.forEach(id => delete state[id]);
      await saveAlertState(db, state);
    }
    const thresholdMs = config.timeout_minutes * 60_000;
    let alerted = 0;
    let recovered = 0;
    for (const item of bindings) {
      const [reported, latest] = await Promise.all([
        db.prepare('SELECT received_at,payload FROM pilot_gateway_status WHERE device_id=?').bind(item.device_id)
          .first<{ received_at: number; payload: string }>(),
        db.prepare('SELECT received_at,payload FROM live_v2 WHERE device_id=?').bind(item.device_id)
          .first<{ received_at: number; payload: string }>(),
      ]);
      if (!reported && !latest) continue;
      const report = reported ? JSON.parse(reported.payload) : null;
      const reading = latest ? JSON.parse(latest.payload) : null;
      // Stopping a dedicated test session is not a physical gateway outage.
      if (reading?.profile === SIM_PROFILE) continue;
      if (report?.connection === 'collection_paused' && reported && now-reported.received_at < thresholdMs) continue;
      // A heartbeat or a batch of old points cannot stand in for a recent measurement.
      const lastSeen = Math.max(item.bound_at,
        latest && Number.isFinite(reading?.timestamp) ? Math.min(reading.timestamp, latest.received_at, now) : 0,
        reported && Number.isFinite(report?.collected_at) ? Math.min(report.collected_at, reported.received_at, now) : 0);
      const offlineMs = now - lastSeen;
      const existing = state[item.device_id];
      const lastSeenText = new Date(lastSeen).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
      if (offlineMs >= thresholdMs && !existing) {
        try {
          await sendWebhook(
            config.webhook_url,
            '绿电实验室 · 设备离线提醒',
            `设备：${item.name}（${item.device_id}）\n状态：已超过 ${Math.floor(offlineMs / 60_000)} 分钟未收到有效读数\n最后有效读数或绑定：${lastSeenText}`,
          );
        } catch { continue; }
        state[item.device_id] = { offline_since: lastSeen, alerted_at: now };
        await saveAlertState(db, state);
        alerted++;
      } else if (offlineMs < thresholdMs && existing) {
        try {
          await sendWebhook(
            config.webhook_url,
            '绿电实验室 · 设备已恢复在线',
            `设备：${item.name}（${item.device_id}）\n最新有效读数：${lastSeenText}`,
          );
        } catch { continue; }
        delete state[item.device_id];
        await saveAlertState(db, state);
        recovered++;
      }
    }
    return { checked: bindings.length, alerted, recovered };
  } finally {
    await db.prepare('DELETE FROM settings_v2 WHERE id=? AND value=?').bind(CHECK_LOCK, lock).run();
  }
}
