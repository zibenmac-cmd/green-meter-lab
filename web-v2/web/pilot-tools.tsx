import { useEffect, useRef, useState } from 'react';
import { Bell, Download, Printer } from 'lucide-react';
import { qrModules, washerLink } from './washer-qr.mjs';

type AlertSettings = { enabled: boolean; timeout_minutes: number; has_webhook: boolean };
type Request = (path: string, method?: string, data?: unknown) => Promise<any>;

export function AlertSettingsPanel({api}: {api: Request}) {
  const [settings, setSettings] = useState<AlertSettings|null>(null);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    api('/pilot/alerts').then(result => { if (alive) setSettings(result); })
      .catch(() => { if (alive) setError('无法读取告警配置，请重试。'); });
    return () => { alive = false; };
  }, [api, attempt]);

  async function send(test: boolean) {
    if (!settings || busy) return;
    setBusy(true);
    setMessage('');
    setError('');
    const target = url.trim();
    try {
      if (test) {
        await api('/pilot/alerts/test', 'POST', target ? {webhook_url: target} : {});
        setMessage('已发送测试通知。');
      } else {
        const result = await api('/pilot/alerts', 'PUT', {
          enabled: settings.enabled, timeout_minutes: settings.timeout_minutes,
          ...(target ? {webhook_url: target} : {}),
        });
        setSettings(result);
        setUrl('');
        setMessage('告警配置已保存。');
      }
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <section className="pilot-panel">
    <h2><Bell size={18}/>断网／掉线告警设置</h2>
    <p className="pilot-hint">每 15 分钟检查一次。设备持续缺少有效读数时发出提醒，恢复后再通知一次。</p>
    {settings ? <form className="pilot-form pilot-alert-form" onSubmit={event => {event.preventDefault(); void send(false);}}>
      <label className="pilot-check"><input type="checkbox" checked={settings.enabled} disabled={busy}
        onChange={event=>setSettings({...settings,enabled:event.target.checked})}/>启用掉线提醒</label>
      <label>Webhook 地址<input type="password" autoComplete="off" spellCheck={false} value={url}
        inputMode="url" maxLength={500} onChange={event=>setUrl(event.target.value)}
        placeholder={settings.has_webhook ? '已保存，留空沿用' : 'https://…'}/></label>
      <label>超时分钟数<input type="number" min={5} max={1440} step={1} required
        value={Number.isFinite(settings.timeout_minutes)?settings.timeout_minutes:''}
        onChange={event=>setSettings({...settings,timeout_minutes:event.target.valueAsNumber})}/></label>
      <button className="pilot-button pilot-primary" disabled={busy}>保存</button>
      <button className="pilot-button" type="button" disabled={busy||!(url.trim()||settings.has_webhook)}
        onClick={()=>void send(true)}>发送测试通知</button>
    </form> : !error ? <p className="pilot-hint">正在读取配置…</p> :
      <button className="pilot-button" onClick={()=>{setError('');setAttempt(value=>value+1);}}>重新读取</button>}
    {error&&<p className="pilot-banner pilot-error" role="alert">{error}</p>}
    {message&&<p className="pilot-hint" role="status">{message}</p>}
  </section>;
}

export function WasherSticker({device, close}: {device: {device_id:string; name:string}; close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const url = washerLink(device.device_id);
  useEffect(() => {
    dialog.current?.showModal();
    const qr = qrModules(url);
    const surface = canvas.current;
    const context = surface?.getContext('2d');
    if (!surface || !context) return;
    const scale = 8;
    surface.width = surface.height = (qr.length + 8) * scale;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, surface.width, surface.height);
    context.fillStyle = '#000';
    qr.forEach((row,y) => row.forEach((dark,x) => {
      if (dark) context.fillRect((x+4)*scale, (y+4)*scale, scale, scale);
    }));
  }, [url]);

  function download() {
    canvas.current?.toBlob(blob => {
      if (!blob) return;
      const downloadUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = device.device_id + '-洗衣机二维码.png';
      link.click();
      setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    });
  }

  return <dialog ref={dialog} onClose={close} aria-labelledby="pilot-sticker-title" className="pilot-qr">
    <div className="pilot-qr-sheet">
      <h2 id="pilot-sticker-title">{device.name}</h2>
      <canvas ref={canvas} role="img" aria-label={device.name+'的网页二维码'}/>
      <p>扫一扫查看洗衣机状态</p>
      <a href={url}>{url}</a>
    </div>
    <div className="pilot-actions pilot-qr-actions">
      <button className="pilot-button" onClick={download}><Download size={16}/>下载 PNG</button>
      <button className="pilot-button" onClick={()=>window.print()}><Printer size={16}/>打印贴纸</button>
      <form method="dialog"><button className="pilot-button">关闭</button></form>
    </div>
  </dialog>;
}
