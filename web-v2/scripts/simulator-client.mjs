// Both simulators preview locally unless the caller explicitly requests upload.
import { SIM_PROFILE, simulatorDevice } from '../lib/meter-source.mjs';

export function simulationClient(url, args) {
  const preview = args.includes('--dry-run') || !args.includes('--upload');
  if (!preview && !url) throw Error('上传前请用 --url 或 GML_SITE_URL 指定测试站地址。');
  let origin;
  try { origin = new URL(url || 'http://127.0.0.1'); }
  catch { throw Error('站点地址无效。'); }
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/' ||
      !(origin.protocol === 'https:' || (origin.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))) {
    throw Error('请使用 HTTPS 站点根地址，或本机测试地址。');
  }
  function validateDevice(id) {
    if (!preview && !simulatorDevice(id)) throw Error('请为虚拟电表使用 gml-sim- 开头的独立设备编号。');
  }
  async function send(path, key, body) {
    if (preview) throw Error('预览模式禁止上传');
    validateDevice(body.device_id);
    const payload = { ...body, data_source: 'simulator' };
    if (path === '/api/ingest') {
      payload.profile = SIM_PROFILE;
    } else if (path === '/api/pilot/sync') {
      payload.status = { ...body.status, relay: 'unknown' };
    } else throw Error('不支持的上传路径');
    return fetch(origin.origin + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { 'Content-Type':'application/json', Authorization:'Bearer ' + key },
      body: JSON.stringify(payload),
    });
  }
  return { preview, validateDevice, send };
}
