export const D1_QUOTA_MESSAGE =
  '云端数据库今日免费读取额度已达上限（北京时间每日 08:00 自动重置），已自动暂停高频刷新；树莓派网关数据已在本地安全缓存，恢复后会自动补传。';

export const D1_QUOTA_RE = /daily row read limit|exceeded D1|D1_ERROR/i;
export const D1_QUOTA_COOLDOWN_MS = 300_000;

export function isQuotaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return D1_QUOTA_RE.test(message) || message === D1_QUOTA_MESSAGE;
}

export function formatApiError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '请求失败');
  return isQuotaError(message) ? D1_QUOTA_MESSAGE : message;
}
