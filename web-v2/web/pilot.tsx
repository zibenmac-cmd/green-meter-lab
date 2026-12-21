import { statusOf } from '../lib/washer-status.mjs';
import { MeterSource } from './meter-source';
import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { Activity, ArrowDownToLine, ArrowRight, Clock3, Cloud, Copy, KeyRound, LockKeyhole, Menu, Plug, QrCode, RotateCw, Trash2, Users, WashingMachine, Zap } from 'lucide-react';
import { dayKey, ZONE } from '../lib/energy-v2.mjs';
import AdminSignIn, { authStatusPath, type AuthStatus } from './admin-sign-in';
import PilotSidebar, { pilotSection, type PilotSection } from './pilot-nav';
import { AlertSettingsPanel, WasherSticker } from './pilot-tools';
import { D1_QUOTA_COOLDOWN_MS, formatApiError, isQuotaError } from './quota-guard';
import './pilot.css';
import { ImpactPanel } from './washer-impact';
import WasherBoard, {demoMachines} from './washer-board';
import './washer-board.css';

type Request = (path: string, method?: string, data?: unknown) => Promise<any>;
type Point = { simulated?: boolean; first: number; last: number; power: number; quality: string; segment: number };
type ChartData = { points: Point[]; truncated: boolean };
type Energy = { simulation?: string; kwh: number | null; covered_seconds: number; missing_seconds: number; reference: boolean; estimated: boolean };
type Binding = { floor_number?:number|null; floor_override?:number|null; location?:string; name: string; device_id: string; bound_at?: number };
type Device = Binding & { data_source?:string; gateway_online: boolean | null; collecting: boolean; state: string; offline?: boolean;
  state_at: number | null; active_cycle_started_at: number | null; power: number | null; quality: string | null };

type Cycle = {
  id: string; started_at: number; ended_at: number | null; source: string; outcome: string; program: string | null; updated_by?: string | null;
};
type AutoPhaseSegment = { phase: string; start: number; end: number; duration_s: number; avg_w: number; max_w: number; avg_pf: number | null };
type AutoPhases = { idle_w: number; phases: AutoPhaseSegment[]; current_phase: string | null; spin_count: number; has_heating: boolean; recommended_end_timeout_s: number };
type WashEta = { status: 'finishing' | 'ready' | 'collecting' | 'overdue'; min_minutes: number | null; max_minutes: number | null; median_minutes?: number; source: string; sample_count: number; required_samples: number };
type Detail = Cycle & { energy: Energy; chart: ChartData; marks: {timestamp: number; phase: string; updated_by?: string | null}[]; auto_phases?: AutoPhases; eta?: WashEta | null };
type Viewer = { role: 'public' | 'editor' | 'owner'; email: string | null };
type Report = {
  data_source?: string;
  binding: Binding | null; date: string; now: number; viewer?: Viewer; devices?: Device[];
  active_cycle_started_at?: number | null; state_source?: string; offline?: boolean;
  live?: {timestamp: number; power: number; quality: string; session_id: string} | null;
  stats?: Energy; chart?: ChartData; cycle?: Detail | null; list?: Cycle[];
  collecting?: boolean; gateway_online?: boolean | null; state?: string; state_at?: number | null; relay?: string;
  last_cycle_update?: string | null;
  last_cloud_reading_at?: number | null;
  diagnostic?: { reported_at: number; collected_at: number | null; uploaded_at: number | null; pending: number; mode: string; connection: string } | null;
};
const programs: Record<string,string> = { quick:'快洗', standard:'标准', other:'其他' };
const phases: Record<string,string> = { wash:'洗涤', rinse:'漂洗', spin:'脱水', other:'其他' };
const autoPhaseNames: Record<string,string> = { wash:'洗涤', rinse:'漂洗', spin:'高速脱水', heat:'加热', water:'进/排水', idle:'静置', other:'其他' };
const etaSummary = (eta?: WashEta | null) => {
  if (!eta) return '';
  if (eta.status==='overdue') return '已超过常用时长，等待洗程结束';
  if (eta.status === 'finishing') return `脱水收尾，预计还剩 ${eta.min_minutes}–${eta.max_minutes} 分钟`;
  if (eta.status === 'ready' && eta.min_minutes != null && eta.max_minutes != null) {
    const span = eta.min_minutes === eta.max_minutes ? `${eta.min_minutes}` : `${eta.min_minutes}–${eta.max_minutes}`;
    return `预计还剩 ${span} 分钟（参考 ${eta.sample_count} 次历史洗程）`;
  }
  return `剩余时间样本积累中（${eta.sample_count}/${eta.required_samples}）`;
};
const activeAutoPhases = (auto?: AutoPhases) => (auto?.phases ?? []).filter(p => ['wash','rinse','spin','heat'].includes(p.phase) && p.duration_s >= 30);
function deviceStatus(d:Device,now:number) {
  const state=statusOf(d,now);
  if (state==='paused') return {label:'洗程未结束',tone:'running'};
  if (state==='finished') return {label:'刚洗完',tone:'pending'};
  if (state==='disabled') return {label:'插座已断电',tone:'offline'};
  if (state==='unknown') return {label:'状态待确认',tone:'pending'};
  if (state==='soon') return {label:'快好了',tone:'running'};
  return availability(d.state,d.offline?false:d.gateway_online,d.power!=null);
}
function availability(state?: string, online?: boolean | null, hasStatus = false) {
  if (online === false) return { label:'设备离线', tone:'offline' };
  if (state==='off'||state==='standby') return { label:'空闲可用', tone:'idle' };
  if (state==='running') return { label:'运行中', tone:'running' };
  return { label:hasStatus?'等待有效读数':'状态未知', tone:'pending' };
}
const outcome: Record<string,string> = { active:'进行中', suspected_finished:'疑似结束', interrupted:'采集已中断', complete:'已结束' };
const number = (value: number | null | undefined, digits=2) => value == null ? '—' : value.toLocaleString('zh-CN',{maximumFractionDigits:digits});
const time = (value: number | null | undefined) => value == null ? '暂无' : new Date(value).toLocaleTimeString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit'});
const stamp = (value: number | null | undefined) => value == null ? '暂无' : new Date(value).toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'});
const localInput = (value: number) => new Date(value + ZONE).toISOString().slice(0,19);
const fromInput = (value: string) => Date.parse(value + '+08:00');
const runtime = (value: number) => value < 60 ? `${Math.round(value)} 秒` : value < 3600 ? `${Math.round(value/60)} 分钟` : `${number(value/3600,1)} 小时`;
const precision = (energy?: Energy) => energy?.simulation==='only' ? '模拟用电量' : energy?.simulation==='mixed' ? '含模拟数据' : energy?.reference ? '含参考数据' : energy?.estimated ? '按有功功率估算' : '累计电量读数差';

function demo(date: string): Report {
  const midnight = Date.parse(date+'T00:00:00+08:00');
  const start = midnight + 18*3_600_000, end = start+42*60_000;
  const points = Array.from({length:42},(_,i)=>{
    const first=start+i*60_000;
    const power = Math.max(12, (i<14?155:i<30?95:365)+60*Math.sin(i*1.4));
    return {first,last:first+59_000,power,quality:'calibrated',segment:i<20?1:2};
  }).filter((_,i)=>i!==19 && i!==20);
  const kwh = points.reduce((sum,p)=>sum+p.power/60_000,0);
  const stats = {kwh,covered_seconds:2400,missing_seconds:120,reference:false,estimated:true};
  const cycle: Detail = { id:'demo-cycle',started_at:start,ended_at:end,source:'manual',outcome:'complete',program:'standard',
    energy:stats,chart:{points,truncated:false},marks:[{timestamp:start,phase:'wash'},{timestamp:start+14*60_000,phase:'rinse'},{timestamp:start+30*60_000,phase:'spin'}] };
  return { date, now:end+60_000,binding:{name:'洗衣机 01',device_id:'demo-washer'}, stats,chart:cycle.chart,cycle,list:[cycle],
    gateway_online:true,collecting:true,state:'standby',state_at:end,relay:'unknown',
    live:{timestamp:end,power:2.6,quality:'calibrated',session_id:'demo-session'},
  };
}

function PowerChart({chart, start, end, marks=[], onPickTime}: {
  chart?:ChartData; start:number; end:number; marks?:Detail['marks']; onPickTime?:(timestamp:number)=>void;
}) {
  if (!chart?.points.length) return <div className="pilot-empty"><Activity size={25}/><span>该时段暂无功率记录</span></div>;
  const points = chart.points;
  const max = Math.max(10, Math.ceil(Math.max(...points.map(p=>p.power))/50)*50);
  const left=55, right=733, top=28, bottom=198;
  const x=(t:number)=>left+Math.max(0,Math.min(1,(t-start)/Math.max(1,end-start)))*(right-left);
  const y=(p:number)=>bottom-p/max*(bottom-top);
  function handleClick(e: MouseEvent<SVGSVGElement>) {
    if (!onPickTime) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const svgX = (e.clientX - rect.left) / Math.max(1, rect.width) * 756;
    const ratio = Math.max(0, Math.min(1, (svgX - left) / (right - left)));
    const picked = Math.round((start + ratio * Math.max(1, end - start)) / 1000) * 1000;
    onPickTime(picked);
  }
  return <>
    <svg className="pilot-chart" role="img" aria-label="有功功率曲线，缺失时段断开" viewBox="0 0 756 230"
      style={onPickTime ? { cursor: 'crosshair' } : undefined} onClick={handleClick}>
      {[0,0.25,0.5,0.75,1].map(scale=><g key={scale}>
        <line x1={left} x2={right} y1={y(scale*max)} y2={y(scale*max)} stroke="#dce6dd"/>
        <text x={left-10} y={y(scale*max)+4} textAnchor="end">{number(scale*max,0)}</text>
      </g>)}
      <text x={left} y={16}>W</text>
      {points.map((p,i)=>{
        const previous = points[i-1];
        const color = p.simulated ? '#793daf' : p.quality==='reference' ? '#9c611d' : '#267258';
        const x1=x(p.first), x2=x(p.last);
        return <g key={`${p.first}-${p.segment}`}>
          {previous?.segment===p.segment&&<line x1={x(previous.last)} y1={y(previous.power)} x2={x1} y2={y(p.power)} stroke={color} strokeWidth="2"/>}
          {x2-x1<1 ? <circle cx={x1} cy={y(p.power)} r="2" fill={color}/> : <line x1={x1} y1={y(p.power)} x2={x2} y2={y(p.power)} stroke={color} strokeWidth="2"/>}
          <title>{stamp(p.first)} · {number(p.power,1)} W{p.simulated?' · 模拟':p.quality==='reference'?' · 参考':''}</title>
        </g>;
      })}
      {marks.map(mark=><line key={mark.timestamp} x1={x(mark.timestamp)} x2={x(mark.timestamp)} y1={top} y2={bottom} stroke="#b27333" strokeDasharray="4 5"><title>{phases[mark.phase]} · {time(mark.timestamp)}{mark.updated_by?` · ${mark.updated_by}`:''}</title></line>)}
      {[0,0.25,0.5,0.75,1].map((part,i)=><text key={part} x={x(start+part*(end-start))} y={224} textAnchor={i===0?'start':i===4?'end':'middle'}>{time(start+part*(end-start))}</text>)}
    </svg>
    <p className="pilot-hint">{points.some(p=>p.simulated)&&'紫线为模拟功率。'}绿线为标定功率，橙线为参考功率。断线表示缺失。{onPickTime&&'点击曲线任意位置可自动填入阶段标注时间。'}{chart.truncated&&'此时段图表仅显示前 1,600 个点。'}</p>
  </>;
}

function nextWasherSuggestion(devices: Binding[]) {
  const existing = new Set(devices.map(d => d.device_id.toLowerCase()));
  for (let i = devices.length + 1; i <= 99; i++) {
    const num = String(i).padStart(2, '0');
    const id = `washer-${num}`;
    if (!existing.has(id)) return { device_id: id, name: `洗衣机 ${num}` };
  }
  return { device_id: '', name: '新洗衣机' };
}

function BindingForm({binding, suggestion, save, busy}: {
  binding: Binding | null;
  suggestion: { device_id: string; name: string };
  save: (data: Binding & { issueKey: boolean }) => void;
  busy: boolean;
}) {
  const [device,setDevice]=useState(binding?.device_id ?? suggestion.device_id);
  const [name,setName]=useState(binding?.name ?? suggestion.name);
  const [floor,setFloor]=useState(String(binding?.floor_override??''));
  const [place,setPlace]=useState(binding?.location??'');
  const [issueKey,setIssueKey]=useState(!binding);
  return <form className="pilot-form" onSubmit={e=>{e.preventDefault();save({device_id:device.trim(),name:name.trim(),floor_number:floor?Number(floor):null,location:place.trim(),issueKey:!binding&&issueKey});}}>
    <label>插座设备编号<input readOnly={!!binding} required value={device} onChange={e=>setDevice(e.target.value)} pattern="[A-Za-z0-9][A-Za-z0-9_\x2d]{0,63}" placeholder="washer-02"/></label>
    <label>显示名称<input required value={name} onChange={e=>setName(e.target.value)} maxLength={32} placeholder="如：1楼洗衣机02"/></label>
    <label>楼层<input type="number" min={1} max={100} step={1} inputMode="numeric" value={floor} onChange={e=>setFloor(e.target.value)} placeholder={binding?.floor_number?'自动 · '+binding.floor_number+' 楼':'自动匹配楼层或名称'}/></label>
    <label>具体位置（公开显示）<input maxLength={32} value={place} onChange={e=>setPlace(e.target.value)} placeholder="如东侧洗衣房"/></label>
    {!binding&&<label className="pilot-key-check"><input type="checkbox" checked={issueKey} onChange={e=>setIssueKey(e.target.checked)}/>同时生成采集上传密钥</label>}
    <button className="pilot-button pilot-primary" disabled={busy}>{binding?'保存机位':'新增洗衣机'}</button>
  </form>;
}

function ManualCycle({save}: {save:(data:object)=>void}) {
  return <form className="pilot-form" onSubmit={e=>{
    e.preventDefault();
    const values=new FormData(e.currentTarget);
    save({action:'create',started_at:fromInput(String(values.get('start'))),ended_at:fromInput(String(values.get('end')))});
  }}>
    <label>开始时间（UTC+8）<input type="datetime-local" name="start" required step="1"/></label>
    <label>结束时间（UTC+8）<input type="datetime-local" name="end" required step="1"/></label>
    <button className="pilot-button pilot-primary">添加洗程</button>
  </form>;
}

function CycleLabels({cycle, pickedTime, save}: {cycle:Detail; pickedTime:string; save:(data:object)=>void}) {
  const [program,setProgram]=useState(cycle.program ?? '');
  const [phaseTime,setPhaseTime]=useState(pickedTime);
  useEffect(()=>{if(pickedTime)setPhaseTime(pickedTime);},[pickedTime]);
  function phase(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values=new FormData(e.currentTarget);
    save({action:'phase',cycle_id:cycle.id,timestamp:fromInput(phaseTime),phase:values.get('phase')});
  }
  return <div className="pilot-labels">
    <form className="pilot-form" onSubmit={e=>{e.preventDefault();save({action:'program',cycle_id:cycle.id,program:program||null});}}>
      <label>所选程序<select value={program} onChange={e=>setProgram(e.target.value)}><option value="">未知</option>{Object.entries(programs).map(([key,label])=><option value={key} key={key}>{label}</option>)}</select></label>
      <button className="pilot-button">保存程序</button>
    </form>
    <form className="pilot-form" onSubmit={phase}>
      <label>阶段开始（UTC+8，可点击上方曲线自动填入）<input name="time" type="datetime-local" value={phaseTime} onChange={e=>setPhaseTime(e.target.value)} min={localInput(cycle.started_at)} max={cycle.ended_at?localInput(cycle.ended_at):undefined} step="1" required/></label>
      <label>阶段<select name="phase">{Object.entries(phases).map(([key,label])=><option value={key} key={key}>{label}</option>)}</select></label>
      <button className="pilot-button">保存阶段</button>
    </form>
    {cycle.marks.length>0&&<ul className="pilot-marks">{cycle.marks.map(mark=><li key={mark.timestamp}>
      <span>{time(mark.timestamp)} {phases[mark.phase]}{mark.updated_by?`（${mark.updated_by}）`:''}</span><button className="pilot-button" onClick={()=>save({action:'phase',cycle_id:cycle.id,timestamp:mark.timestamp,phase:null})}>移除</button>
    </li>)}</ul>}
  </div>;
}

function MembersPanel({editors, save, busy}: {editors:string[]; save:(next:string[])=>void; busy:boolean}) {
  const [email,setEmail]=useState('');
  return <section className="pilot-panel">
    <h2><Users size={19}/> 协作成员管理</h2>
    <p className="pilot-hint">添加 Google 邮箱后，成员登录可查看诊断、补记洗程、点击曲线标注与导出数据，但不能修改设备绑定或采集密钥。</p>
    <form className="pilot-form" onSubmit={e=>{
      e.preventDefault();
      const cleaned=email.trim().toLowerCase();
      if(!cleaned)return;
      save([...new Set([...editors,cleaned])]);
      setEmail('');
    }}>
      <label>成员 Google 邮箱<input type="email" required value={email} onChange={e=>setEmail(e.target.value)} placeholder="teammate@gmail.com"/></label>
      <button className="pilot-button pilot-primary" disabled={busy}>添加协作成员</button>
    </form>
    {editors.length>0?<ul className="pilot-marks">{editors.map(item=><li key={item}>
      <span>{item}</span><button type="button" className="pilot-button" disabled={busy} onClick={()=>save(editors.filter(x=>x!==item))}>移除</button>
    </li>)}</ul>:<p className="pilot-hint">暂未添加协作成员。</p>}
  </section>;
}

type CollectorKeyItem = {
  id: string;
  device_id: string;
  device_name: string | null;
  pilot_bound: boolean;
  created_at: number | null;
  key_hint: string;
  note: string | null;
  scope: string;
  last_upload_at: number | null;
  gateway_online: boolean;
};

type IssuedCollectorKey = {
  id: string;
  device_id: string;
  key: string;
  key_hint: string;
  note: string | null;
  created_at: number;
  revoked_previous?: number;
};

type UnifiedDeviceItem = {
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
  data_source?: string;
  quality: string | null;
  state: string;
  connection: string | null;
  mode: string | null;
  pending: number | null;
  last_reading_at: number | null;
  last_gateway_at: number | null;
  last_upload_at: number | null;
};

type InventorySummary = {
  total_devices: number;
  online_meters: number;
  collecting_meters: number;
  registered_devices: number;
  pilot_bound_devices: number;
  dedicated_keys: number;
  legacy_key_configured: boolean;
};

const deviceStates: Record<string, string> = {
  running: '运行中',
  standby: '待机',
  off: '关闭',
  unknown: '状态未知',
};

function downloadCollectorKeyTxt(issued: { device_id: string; key: string; note?: string | null; created_at?: number }) {
  const content = [
    `设备编号: ${issued.device_id}`,
    `采集密钥: ${issued.key}`,
    `备注: ${issued.note || '无'}`,
    `签发时间: ${stamp(issued.created_at ?? Date.now())}`,
    `站点地址: ${location.origin}`,
  ].join('\r\n');
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${issued.device_id}-key.txt`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CollectorKeyPanel({api, busy, notify, setError, onRefresh}: {
  api:Request; busy:boolean; notify:(msg:string)=>void; setError:(msg:string)=>void; onRefresh:()=>void;
}) {
  const [device,setDevice]=useState('');
  const [note,setNote]=useState('');
  const [replaceExisting,setReplaceExisting]=useState(false);
  const [issued,setIssued]=useState<IssuedCollectorKey|null>(null);
  const [keys,setKeys]=useState<CollectorKeyItem[]>([]);
  const [devices,setDevices]=useState<UnifiedDeviceItem[]>([]);
  const [summary,setSummary]=useState<InventorySummary|null>(null);
  const [legacyConfigured,setLegacyConfigured]=useState(false);
  const [keysLoading,setKeysLoading]=useState(true);
  const [working,setWorking]=useState(false);
  const [renamingId,setRenamingId]=useState<string|null>(null);
  const [renameValue,setRenameValue]=useState('');
  const deviceInputRef=useRef<HTMLInputElement>(null);

  const loadKeys=useCallback(async()=>{
    try{
      const res=await api('/collector/keys');
      setKeys(Array.isArray(res?.keys)?res.keys:[]);
      setDevices(Array.isArray(res?.devices)?res.devices:[]);
      setSummary(res?.summary??null);
      setLegacyConfigured(Boolean(res?.legacy_key_configured));
    }catch(err){
      setError(formatApiError(err));
    }finally{
      setKeysLoading(false);
    }
  },[api,setError]);

  useEffect(()=>{void loadKeys();},[loadKeys]);

  async function handleRevoke(item: CollectorKeyItem) {
    if(working||busy)return;
    const risk=(item.gateway_online||item.pilot_bound)
      ? `警告：设备「${item.device_id}」${item.gateway_online?'当前正在在线上传':'已绑定洗衣机看板'}，吊销该密钥（${item.key_hint}）将立即导致对应设备停止上传数据！确认吊销？`
      : `确认吊销设备「${item.device_id}」的采集密钥（${item.key_hint}）？吊销后无法恢复。`;
    if(!window.confirm(risk))return;
    setWorking(true);setError('');
    try{
      await api('/collector/keys','DELETE',{id:item.id});
      await loadKeys();
      notify(`已吊销 ${item.device_id} 的采集密钥`);
    }catch(err){setError(formatApiError(err));}
    finally{setWorking(false);}
  }

  async function handleRevokeLegacy() {
    if(working||busy)return;
    if(!window.confirm('确认吊销旧版通用采集密钥？使用该通用密钥的设备将立即停止上传数据。'))return;
    setWorking(true);setError('');
    try{
      await api('/collector/keys','DELETE',{legacy:true});
      await loadKeys();
      notify('已吊销旧版通用采集密钥');
    }catch(err){setError(formatApiError(err));}
    finally{setWorking(false);}
  }

  async function handleRenameSubmit(e: FormEvent, deviceId: string) {
    e.preventDefault();
    if(working||busy)return;
    setWorking(true);setError('');
    try{
      await api('/collector/devices','POST',{device_id:deviceId,name:renameValue.trim()});
      setRenamingId(null);
      setRenameValue('');
      await loadKeys();
      onRefresh();
      notify(`已更新 ${deviceId} 的设备名称`);
    }catch(err){setError(formatApiError(err));}
    finally{setWorking(false);}
  }

  async function handleTogglePilot(item: UnifiedDeviceItem) {
    if(working||busy||item.kind==='floor')return;
    if(item.pilot_bound&&!window.confirm(`确认解绑「${item.name}」（${item.device_id}）的洗衣机看板？历史洗程与电量记录会保留。`))return;
    setWorking(true);setError('');
    try{
      if(item.pilot_bound){
        await api('/pilot/binding','DELETE',{device_id:item.device_id});
        notify(`已解绑 ${item.device_id} 的洗衣机看板`);
      }else{
        await api('/pilot/binding','PUT',{device_id:item.device_id,name:item.name});
        notify(`已将 ${item.device_id} 绑定到洗衣机看板`);
      }
      await loadKeys();
      onRefresh();
    }catch(err){setError(formatApiError(err));}
    finally{setWorking(false);}
  }

  async function handleDeleteDevice(item: UnifiedDeviceItem) {
    if(working||busy)return;
    const keyNote=item.key_count>0?`并吊销其 ${item.key_count} 个专属密钥`:'';
    if(!window.confirm(`确认移除闲置设备「${item.name}」（${item.device_id}）的台账与在线快照${keyNote}？历史电量记录 readings_v2 会保留。`))return;
    setWorking(true);setError('');
    try{
      await api('/collector/devices','DELETE',{device_id:item.device_id});
      await loadKeys();
      onRefresh();
      notify(`已移除闲置设备记录 ${item.device_id}`);
    }catch(err){setError(formatApiError(err));}
    finally{setWorking(false);}
  }

  return <section className="pilot-panel">
    <div className="pilot-panel-head">
      <div>
        <h2><KeyRound size={19}/> 设备、运行电表与采集密钥统一管理</h2>
        <p className="pilot-hint">集中查看所有运行中电表、已登记设备、洗衣机看板绑定与设备上传密钥。</p>
      </div>
      <button type="button" className="pilot-button" disabled={working||busy} onClick={()=>void loadKeys()}><RotateCw size={14}/>刷新台账</button>
    </div>
    {summary&&<div className="pilot-inventory-summary">
      <div><span>在线运行电表</span><strong>{summary.online_meters} <small>台</small></strong><small>采集中 {summary.collecting_meters} 台</small></div>
      <div><span>已注册 / 发现设备</span><strong>{summary.total_devices} <small>台</small></strong><small>已登记 {summary.registered_devices} 台</small></div>
      <div><span>看板已绑定</span><strong>{summary.pilot_bound_devices} <small>台</small></strong><small>洗衣机监测展示</small></div>
      <div><span>专属密钥</span><strong>{summary.dedicated_keys} <small>个</small></strong><small>通用旧密钥：{legacyConfigured?'已启用':'未启用'}</small></div>
    </div>}
    <div className="pilot-key-list-wrap">
      <h3>设备与电表统一台账</h3>
      {keysLoading?<p className="pilot-hint">正在读取后台设备台账…</p>:
      devices.length===0?<p className="pilot-hint">暂未发现任何设备或运行电表。</p>:
      <ul className="pilot-key-list">
        {devices.map(item=><li key={item.device_id} className="pilot-key-item pilot-device-row">
          <div className="pilot-key-meta">
            <div className="pilot-key-title">
              <strong>{item.device_id}</strong>
              <MeterSource source={item.data_source}/>
              {item.name&&item.name!==item.device_id&&<span className="pilot-key-name">{item.name}</span>}
              {item.collecting
                ?<span className="pilot-key-badge pilot-key-badge-online">在线采集中 · {item.power!=null?`${number(item.power,1)} W`:'—'}</span>
                :item.gateway_online
                ?<span className="pilot-key-badge pilot-key-badge-online">网关在线</span>
                :<span className="pilot-key-badge">离线</span>}
              <span className="pilot-key-badge">
                {item.kind==='floor'?'楼层总表':item.registered?'已注册插座':'未登记'}
                {item.floor_number!=null?` · 第 ${item.floor_number} 层`:''}
              </span>
              {item.pilot_bound&&<span className="pilot-key-badge pilot-key-badge-bound">看板已绑定</span>}
              {item.key_count>0
                ?<span className="pilot-key-badge pilot-key-badge-bound">专属密钥 {item.key_count} 个</span>
                :item.unkeyed_active&&legacyConfigured
                ?<span className="pilot-key-badge pilot-key-badge-warn">无专属密钥（可能使用通用旧密钥）</span>
                :<span className="pilot-key-badge">无专属密钥</span>}
            </div>
            <div className="pilot-key-details">
              <span>显示名称：{item.name}</span>
              <span>状态：{deviceStates[item.state]??item.state}</span>
              {item.mode&&<span>联网：{item.mode==='pi-hotspot'?'方案1·热点':item.mode==='socket-wifi'?'方案2·插座WiFi':item.mode}</span>}
              {!item.mode&&item.connection&&<span>连接：{item.connection}</span>}
              {item.pending!=null&&<span>待补传：{item.pending} 条</span>}
              <span>最近上报：{item.last_upload_at?stamp(item.last_upload_at):'尚无上传'}</span>
            </div>
            {renamingId===item.device_id&&<form className="pilot-form pilot-rename-form" onSubmit={e=>void handleRenameSubmit(e,item.device_id)}>
              <label>设备名称<input required maxLength={32} value={renameValue} onChange={e=>setRenameValue(e.target.value)}/></label>
              <button className="pilot-button pilot-primary" disabled={working||busy}>保存名称</button>
              <button type="button" className="pilot-button" onClick={()=>{setRenamingId(null);setRenameValue('');}}>取消</button>
            </form>}
          </div>
          <div className="pilot-actions">
            <button type="button" className="pilot-button" disabled={working||busy} onClick={()=>{
              setRenamingId(item.device_id);
              setRenameValue(item.name);
            }}>改名</button>
            <button type="button" className="pilot-button" disabled={working||busy} onClick={()=>{
              setDevice(item.device_id);
              setReplaceExisting(item.key_count>0);
              deviceInputRef.current?.scrollIntoView({behavior:'smooth',block:'center'});
              deviceInputRef.current?.focus();
            }}><RotateCw size={14}/>{item.key_count>0?'轮换密钥':'签发密钥'}</button>
            {item.kind!=='floor'&&<button type="button" className="pilot-button" disabled={working||busy} onClick={()=>void handleTogglePilot(item)}>
              {item.pilot_bound?'解绑看板':'绑定看板'}
            </button>}
            {!item.gateway_online&&!item.pilot_bound&&<button type="button" className="pilot-button pilot-button-danger" disabled={working||busy}
              onClick={()=>void handleDeleteDevice(item)}><Trash2 size={14}/>移除闲置记录</button>}
          </div>
        </li>)}
      </ul>}
    </div>
    <div className="pilot-key-list-wrap">
      <h3>签发采集密钥</h3>
      <p className="pilot-hint">为单台插座生成仅限上传（upload_only）的采集密钥，虚拟电表请单独使用 gml-sim- 开头的测试编号。请仔细核对设备编号，避免误发或覆盖现场运行设备密钥。</p>
      <form className="pilot-form" onSubmit={async e=>{
        e.preventDefault();
        if(working||busy)return;
        setWorking(true);setError('');
        try{
          const res=await api('/collector/bind','POST',{
            device_id:device.trim(),
            note:note.trim(),
            replace_existing:replaceExisting,
          });
          setIssued(res);
          setDevice('');
          setNote('');
          setReplaceExisting(false);
          await loadKeys();
          onRefresh();
          notify(res.revoked_previous?`已为 ${res.device_id} 轮换密钥（同时吊销 ${res.revoked_previous} 个旧密钥）`:`已为 ${res.device_id} 生成新采集密钥`);
        }catch(err){setError(formatApiError(err));}
        finally{setWorking(false);}
      }}>
        <label>插座设备编号<input ref={deviceInputRef} required value={device} onChange={e=>setDevice(e.target.value)}
          pattern="[A-Za-z0-9][A-Za-z0-9_\x2d]{0,63}" placeholder="例如 company-pi-01（请勿误填现场运行编号）"
          autoComplete="off" spellCheck={false}/></label>
        <label>密钥备注（可选）<input value={note} onChange={e=>setNote(e.target.value)} maxLength={60}
          placeholder="可选备注，如：公司测试树莓派"/></label>
        <label className="pilot-check pilot-key-check"><input type="checkbox" checked={replaceExisting}
          onChange={e=>setReplaceExisting(e.target.checked)}/>同时吊销该设备编号下的旧密钥（轮换）</label>
        <button className="pilot-button pilot-primary" disabled={working||busy}>生成采集密钥</button>
      </form>
      {issued&&<div className="pilot-key-issued">
        <div className="pilot-form">
          <label>设备 {issued.device_id} 新密钥（离开页面后隐藏，请立即保存）<input readOnly value={issued.key} onFocus={e=>e.currentTarget.select()} spellCheck={false}/></label>
          <button type="button" className="pilot-button" onClick={async()=>{try{await navigator.clipboard.writeText(issued.key);notify('已复制采集密钥');}catch{notify('请手动选中复制');}}}><Copy size={15}/>复制密钥</button>
          <button type="button" className="pilot-button" onClick={()=>downloadCollectorKeyTxt(issued)}><ArrowDownToLine size={15}/>下载密钥存档</button>
          <button type="button" className="pilot-button" onClick={()=>setIssued(null)}>隐藏</button>
        </div>
      </div>}
    </div>
    <div className="pilot-key-list-wrap">
      <h3>已签发采集密钥明细</h3>
      {keysLoading?<p className="pilot-hint">正在读取采集密钥列表…</p>:
      keys.length===0&&!legacyConfigured?<p className="pilot-hint">暂未签发采集密钥。</p>:
      <ul className="pilot-key-list">
        {keys.map(item=><li key={item.id} className="pilot-key-item">
          <div className="pilot-key-meta">
            <div className="pilot-key-title">
              <strong>{item.device_id}</strong>
              {item.device_name&&item.device_name!==item.device_id&&<span className="pilot-key-name">{item.device_name}</span>}
              {item.pilot_bound&&<span className="pilot-key-badge pilot-key-badge-bound">看板已绑定</span>}
              {item.gateway_online&&<span className="pilot-key-badge pilot-key-badge-online">在线上传中</span>}
            </div>
            <div className="pilot-key-details">
              <span>摘要 <code>{item.key_hint}</code></span>
              {item.note&&<span>备注：{item.note}</span>}
              <span>签发时间：{stamp(item.created_at)}</span>
              <span>最近上传：{item.last_upload_at?stamp(item.last_upload_at):'尚无上传'}</span>
            </div>
          </div>
          <div className="pilot-actions">
            <button type="button" className="pilot-button" disabled={working||busy} onClick={()=>{
              setDevice(item.device_id);
              setNote(item.note||'');
              setReplaceExisting(true);
              deviceInputRef.current?.scrollIntoView({behavior:'smooth',block:'center'});
              deviceInputRef.current?.focus();
            }}><RotateCw size={14}/>轮换</button>
            <button type="button" className="pilot-button pilot-button-danger" disabled={working||busy}
              onClick={()=>void handleRevoke(item)}><Trash2 size={14}/>吊销</button>
          </div>
        </li>)}
        {legacyConfigured&&<li className="pilot-key-item pilot-key-item-legacy">
          <div className="pilot-key-meta">
            <div className="pilot-key-title">
              <strong>旧版通用采集密钥</strong>
              <span className="pilot-key-badge">不限设备编号</span>
            </div>
            <div className="pilot-key-details">
              <span>兼容旧版 <code>ingest_key_hash</code> 配置；建议全部迁移为单设备密钥后吊销。</span>
            </div>
          </div>
          <div className="pilot-actions">
            <button type="button" className="pilot-button pilot-button-danger" disabled={working||busy}
              onClick={()=>void handleRevokeLegacy()}><Trash2 size={14}/>吊销通用密钥</button>
          </div>
        </li>}
      </ul>}
    </div>
  </section>;
}

export default function Pilot({api}: {api:Request}) {
  const today=dayKey(Date.now());
  const [date,setDate]=useState(today);
  const [mode,setMode]=useState<'real'|'demo'>('real');
  const [auth,setAuth]=useState(false);
  const [authStatus,setAuthStatus]=useState<AuthStatus|null>(null);
  const [loading,setLoading]=useState(true);
  const [login,setLogin]=useState(false);
  const [data,setData]=useState<Report|null>(null);
  const [section,setSection]=useState(pilotSection);
  const [compact,setCompact]=useState(()=>localStorage.getItem('gml-washer-compact')==='1');
  const [mobileOpen,setMobileOpen]=useState(false);
  const mobileToggle=useRef<HTMLButtonElement>(null);
  const focusSection=useRef(false);
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const [cycleId,setCycleId]=useState('');
  const [deviceId,setDeviceId]=useState(()=>new URLSearchParams(location.search).get('device')||'');
  const [bindingEdit,setBindingEdit]=useState<Binding|null>(null);
  const [issuedOnAdd,setIssuedOnAdd]=useState<{device_id:string; name:string; key:string}|null>(null);
  const [sticker,setSticker]=useState<Binding|null>(null);
  const [pickedTime,setPickedTime]=useState('');
  const [editors,setEditors]=useState<string[]>([]);
  const [tick,setTick]=useState(0);
  const [busy,setBusy]=useState(false);
  const quotaPausedUntil=useRef(0);
  const sample=mode==='demo';
  const role=data?.viewer?.role ?? 'public';
  const isOwner=auth && role==='owner';
  const manage=section==='management'&&auth&&!sample;
  const overview=section==='overview';
  const impact=section==='impact';
  const brief=overview || impact || (section==='management'&&!auth);
  const [demoAt,setDemoAt]=useState(Date.now);
  const needsLogin=!auth&&!sample&&(login||section==='management'||impact);

  useEffect(()=>{
    const readSection=()=>{
      setSection(pilotSection());
      const requested=new URLSearchParams(location.search).get('device')||'';
      setDeviceId(prior=>{
        return requested===prior?prior:requested;
      });
    };
    const back=()=>{
      readSection();
      setCycleId('');
      setPickedTime('');
      setData(null);
    };
    window.addEventListener('popstate',back);
    window.addEventListener('hashchange',readSection);
    return ()=>{
      window.removeEventListener('popstate',back);
      window.removeEventListener('hashchange',readSection);
    };
  },[]);
  useEffect(()=>localStorage.setItem('gml-washer-compact',compact?'1':'0'),[compact]);
  useEffect(()=>{
    if(location.hash!=='#'+section)return;
    const frame=requestAnimationFrame(()=>{
      const target=document.getElementById(section);
      if(focusSection.current)target?.focus({preventScroll:true});
      target?.scrollIntoView({block:'start'});
      focusSection.current=false;
    });
    return ()=>cancelAnimationFrame(frame);
  },[section,manage,needsLogin,!!data]);
  useEffect(()=>{
    if(!mobileOpen)return;
    const desktop=window.matchMedia('(min-width: 861px)');
    const frame=requestAnimationFrame(()=>document.querySelector<HTMLButtonElement>('.pilot-drawer-close')?.focus());
    const onResize=()=>{if(desktop.matches)setMobileOpen(false);};
    const onKey=(event:KeyboardEvent)=>{
      if(event.key==='Escape'){
        setMobileOpen(false);
        mobileToggle.current?.focus();
      }
    };
    window.addEventListener('keydown',onKey);
    desktop.addEventListener('change',onResize);
    return ()=>{
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown',onKey);
      desktop.removeEventListener('change',onResize);
    };
  },[mobileOpen]);

  useEffect(()=>{
    let alive=true;
    api(authStatusPath()).then(value=>{if(alive){setAuth(value.authenticated);setAuthStatus(value);}})
      .catch(()=>{if(alive)setError('暂时无法连接网站后端');}).finally(()=>{if(alive)setLoading(false);});
    return ()=>{alive=false;};
  },[api]);
  useEffect(()=>{
    if(mode==='demo'||impact)return;
    let alive=true, inFlight=false, refreshChartAt=0, lastFetchedAt=0;
    let lastCycleUpdate: string | null | undefined;
    const isToday=date===today;
    const query=new URLSearchParams(brief ? {live:'1',...(deviceId?{device:deviceId}:{})}
      : {date,...(deviceId?{device:deviceId}:{}),...(cycleId?{cycle:cycleId}:{})});
    async function load(force=false) {
      if(inFlight||!alive)return;
      if(!force && ((typeof document!=='undefined' && document.hidden) || Date.now()<quotaPausedUntil.current))return;
      inFlight=true;
      try {
        let full=brief || refreshChartAt===0 || (isToday && Date.now()>=refreshChartAt);
        let response: Report=await api('/pilot?'+query+(full?'':'&live=1'));
        if(!full && isToday && response.last_cycle_update!==lastCycleUpdate){
          full=true;
          response=await api('/pilot?'+query);
        }
        if(full)refreshChartAt=isToday ? Date.now()+600_000 : Number.POSITIVE_INFINITY;
        lastCycleUpdate=response.last_cycle_update;
        lastFetchedAt=Date.now();
        quotaPausedUntil.current=0;
        if(alive){
          setData(prior=>full||!prior||prior.binding?.device_id!==response.binding?.device_id ? response : {...prior,...response});
          setError('');
        }
      } catch(e) {
        if(refreshChartAt!==0)refreshChartAt=Date.now()+60_000;
        if(isQuotaError(e))quotaPausedUntil.current=Date.now()+D1_QUOTA_COOLDOWN_MS;
        if(alive){setData(null);setError(formatApiError(e));}
      } finally {inFlight=false;}
    }
    const onVisible=()=>{
      if(typeof document!=='undefined' && !document.hidden && Date.now()-lastFetchedAt>=15_000 && Date.now()>=quotaPausedUntil.current)void load(true);
    };
    void load(true);
    const interval=setInterval(()=>void load(false),20_000);
    if(typeof document!=='undefined')document.addEventListener('visibilitychange',onVisible);
    return ()=>{
      alive=false;
      clearInterval(interval);
      if(typeof document!=='undefined')document.removeEventListener('visibilitychange',onVisible);
    };
  },[api,auth,mode,date,today,deviceId,cycleId,tick,brief,impact]);
  useEffect(()=>{
    if(!manage||!isOwner)return;
    let alive=true;
    api('/pilot/members').then(res=>{if(alive&&Array.isArray(res.editors))setEditors(res.editors);}).catch(()=>{});
    return ()=>{alive=false;};
  },[api,manage,isOwner,tick]);

  async function action(fn:()=>Promise<void>) {
    if(busy)return;
    setBusy(true);setMessage('');setError('');
    try { await fn(); } catch(e) { setError(formatApiError(e)); }
    finally { setBusy(false); }
  }

  const report=sample?demo(date):data;
  const binding=report?.binding;
  const stats=report?.date===date?report?.stats:undefined;
  const cycle=report?.cycle;
  const diagnostic=report?.diagnostic;
  const sameDay=report?.date===date;
  const chartStart=Date.parse(date+'T00:00:00+08:00');
  const current=report?.state ?? 'unknown';
  const devices=report?.devices??[];
  const chosen=devices.find(d=>d.device_id===binding?.device_id);
  const status=chosen&&report?deviceStatus(chosen,report.now):availability(current, report?.offline || diagnostic?.connection==='offline' ? false : report?.gateway_online, !!report?.live);
  const firstObserved=useRef<{key:string; start:number}|null>(null);
  const [runMinutes,setRunMinutes]=useState<number|null>(null);
  const observedAt=report?.active_cycle_started_at??report?.state_at;
  useEffect(()=>{
    if(current!=='running'||!binding?.device_id||observedAt==null){
      firstObserved.current=null;
      setRunMinutes(null);
      return;
    }
    const stable=report?.active_cycle_started_at!=null||report?.state_source==='gateway_rule';
    const key=binding.device_id;
    if(stable||firstObserved.current?.key!==key) firstObserved.current={key,start:observedAt};
    const started=firstObserved.current.start;
    const update=()=>setRunMinutes(Math.max(0,Math.floor((Date.now()-started)/60_000)));
    update();
    const timer=setInterval(update,15_000);
    return()=>clearInterval(timer);
  },[current,binding?.device_id,observedAt,report?.active_cycle_started_at,report?.state_source]);
  const source=sample?'demo':report?.data_source;
  const simulated=source==='simulator'||sample;
  const gatewayName=simulated?'模拟器':source==='meter'?'采集网关':'网关';
  const cloud=report?.gateway_online==null?'未知':report.gateway_online?'在线':'离线';
  const relay=report?.relay==='on'?'供电中':report?.relay==='off'?'已断电':'未知';
  const collected=diagnostic?.collected_at??report?.live?.timestamp;
  const uploaded=diagnostic?.uploaded_at??report?.last_cloud_reading_at;
  const connected = report?.collecting ? '读数正常' : collected ? '读数中断' : '等待读数';
  const currentPhase=report?.state==='running'&&cycle?.outcome==='active'?cycle.marks.at(-1):null;
  const sidebarStatus=sample?'正在查看演示':overview?'前台每 20 秒更新':impact?'洗衣房汇总':gatewayName+cloud;

  function selectDevice(next: string, clear = true) {
    const url=new URL(location.href);
    if(next)url.searchParams.set('device',next);
    else url.searchParams.delete('device');
    if(url.href!==location.href)history.pushState(null,'',url);
    if(clear)setData(prior=>prior&&({...prior,binding:null,live:null,collecting:false,stats:undefined,
      gateway_online:null,offline:false,state:'unknown',state_at:null,active_cycle_started_at:null,diagnostic:null,
      last_cloud_reading_at:null,relay:undefined,cycle:null,list:undefined,chart:undefined}));
    setDeviceId(next);setCycleId('');setPickedTime('');
  }

  function navigate(next:PilotSection) {
    setMobileOpen(false);
    setMessage('');
    setLogin(false);
    if((next==='management'||next==='impact')&&sample)setMode('real');
    if(location.hash!=='#'+next)history.pushState(null,'','#'+next);
    if(next===section){
      const target=document.getElementById(next);
      target?.focus({preventScroll:true});
      target?.scrollIntoView({block:'start'});
    } else {
      focusSection.current=true;
      setSection(next);
    }
  }

  function closeDrawer() {
    setMobileOpen(false);
    mobileToggle.current?.focus();
  }

  function saveCycle(payload:object) {
    void action(async()=>{
      const result=await api('/pilot/cycle','POST',{...payload,device_id:binding?.device_id});
      setCycleId(result.id);setTick(x=>x+1);setMessage('洗程记录已保存');
    });
  }
  function switchMode(value:'real'|'demo') {
    if(value==='demo')setDemoAt(Date.now());
    setMode(value);setLogin(false);setCycleId('');setError('');setMessage('');
    navigate('overview');
  }

  return <div className={`pilot-shell${compact?' pilot-shell-compact':''}`}>
    <PilotSidebar active={section} compact={compact} mobileOpen={mobileOpen} summary={sidebarStatus}
      gatewayOnline={sample||overview||impact?null:report?.gateway_online??null} toggleCompact={()=>setCompact(value=>!value)}
      closeMobile={closeDrawer} navigate={navigate}/>
    {mobileOpen&&<button type="button" className="pilot-drawer-backdrop" aria-label="关闭侧栏" onClick={closeDrawer}/>}
    <div className="pilot-content">
    <header className="pilot-header"><div className="pilot-container pilot-header-inner">
      <div className="pilot-mobile-brand">
        <button type="button" ref={mobileToggle} className="pilot-side-icon" aria-label="打开导航"
          aria-controls="pilot-sidebar" aria-expanded={mobileOpen} onClick={()=>setMobileOpen(true)}><Menu size={21}/></button>
        <a className="pilot-brand" href="/washer" aria-label="洗衣机监测首页">绿电实验室</a>
      </div>
      <div className="pilot-actions">
        <button className="pilot-button" onClick={()=>switchMode(sample?'real':'demo')}>{sample?'查看真实记录':'查看演示'}</button>
        {!auth&&!sample&&!impact&&section!=='management'&&<button className="pilot-button" onClick={()=>setLogin(!login)}><LockKeyhole size={15}/>登录</button>}
      </div>
    </div></header>
    <main className="pilot-container pilot-main" aria-busy={loading}>
      {sample&&<p className="pilot-banner">演示模式 · 以下为示例数据</p>}
      {error&&<p className="pilot-banner pilot-error" role="alert"><span>{error}</span><button type="button" className="pilot-button" onClick={()=>setTick(x=>x+1)}>重试</button></p>}
      {message&&<p className="pilot-banner" role="status">{message}</p>}
      {needsLogin&&<section id={section==='management'?'management':impact?'impact':undefined} tabIndex={-1} className="pilot-panel pilot-anchor">
        <h2><LockKeyhole size={17}/> {impact?'登录后查看节能统计':'管理登录'}</h2>
        <AdminSignIn api={api} status={authStatus} layout="pilot" onSuccess={()=>{setAuth(true);setLogin(false);}}/>
      </section>}
      {overview&&!data&&!sample&&!error&&<div className="pilot-panel" role="status">正在查询空闲机位…</div>}
      {overview&&(data||sample)&&<WasherBoard key={mode} devices={sample?demoMachines(demoAt):devices}
        now={sample?demoAt:data?.now??Date.now()} selected={deviceId} sample={sample}
        pick={id=>{if(id!==deviceId)selectDevice(id,false);}}
        details={(id,target)=>{if(id!==deviceId)selectDevice(id);navigate(target);}}
        refresh={()=>setTick(x=>x+1)} sticker={d=>setSticker(d)} owner={isOwner} manage={()=>navigate('management')}/>}
      {impact&&auth&&<ImpactPanel api={api}/>}
      {!overview&&!impact&&<div className="pilot-page-title pilot-anchor" id={manage?'management':'overview'} tabIndex={-1}><div><div className="pilot-title-line"><h1>{manage?'监测管理':'洗衣机监测'}</h1>{binding&&<MeterSource source={source}/>}</div><p>{binding?(binding.name===binding.device_id?binding.name:`${binding.name} · ${binding.device_id}`):'洗衣机用电试点'}{auth&&data?.viewer?.email?` · ${isOwner?'主管理员':'协作成员'}（${data.viewer.email}）`:!sample?' · 公开只读监测':''}</p></div></div>}
      {!overview&&!impact&&devices.length>0&&!sample&&<section className="pilot-device-group" aria-label="全部洗衣机状态">
        <div className="pilot-device-head">
          <div className="pilot-device-summary">
            <h2>全部洗衣机（{devices.length} 台）</h2>
            <div className="pilot-device-counts">
              <span className="pilot-count-pill" data-tone="idle">空闲 {devices.filter(d=>d.data_source!=='simulator'&&deviceStatus(d,report!.now).tone==='idle').length}</span>
              <span className="pilot-count-pill" data-tone="running">运行中 {devices.filter(d=>d.data_source!=='simulator'&&deviceStatus(d,report!.now).tone==='running').length}</span>
              <span className="pilot-count-pill" data-tone="offline">离线 {devices.filter(d=>d.data_source!=='simulator'&&deviceStatus(d,report!.now).tone==='offline').length}</span>
            </div>
          </div>
          {isOwner&&!manage&&<button type="button" className="pilot-button" onClick={()=>navigate('management')}>+ 添加 / 管理洗衣机</button>}
        </div>
        <div className="pilot-device-wall">{devices.map(device=>{
          const card=deviceStatus(device,report!.now);
          const mins=card.tone==='running'&&device.active_cycle_started_at&&report?.now
            ? Math.max(1,Math.floor((report.now-device.active_cycle_started_at)/60_000))
            : null;
          return <button key={device.device_id} type="button" className="pilot-device-card"
            aria-pressed={device.device_id===binding?.device_id} onClick={()=>{if(device.device_id!==binding?.device_id)selectDevice(device.device_id);}}>
            <div className="pilot-device-card-top">
              <span>{device.name}</span>
              <MeterSource source={device.data_source}/>
            </div>
            <strong data-tone={card.tone}>{device.data_source==='simulator'&&card.tone==='idle'?'模拟空闲':device.data_source==='simulator'&&card.tone==='running'?'模拟运行':card.label}{mins!==null?` · ${mins} 分钟`:''}</strong>
            <small>{device.collecting&&device.power!=null?`${number(device.power,1)} W${device.data_source!=='simulator'&&device.quality==='reference'?'（参考）':''}`:device.device_id}</small>
          </button>;
        })}</div>
      </section>}
      {!impact&&!manage&&!sample&&!binding&&deviceId&&report&&<p className="pilot-banner">此设备链接暂无可用绑定，请选择其他洗衣机。</p>}
      {sticker&&<WasherSticker key={sticker.device_id} device={sticker} close={()=>setSticker(null)}/>}
      {overview||impact?null:manage ? <>
        {isOwner&&<>
          <section className="pilot-panel">
            <h2>洗衣机绑定与新增（已绑定 {devices.length} / 20 台）</h2>
            <p className="pilot-hint">每新增一台洗衣机，顶部「全部洗衣机」卡片墙会自动增加对应状态卡片并支持独立切换查看（仅主管理员可修改）。</p>
            {devices.length>0&&<ul className="pilot-binding-list">{devices.map(item=>{
              const card=deviceStatus(item,report!.now);
              return <li key={item.device_id}>
                <div className="pilot-binding-info">
                  <div className="pilot-key-title">
                    <strong>{item.name}</strong>
                    <span className="pilot-count-pill" data-tone={card.tone}>{card.label}</span>
                    <MeterSource source={item.data_source}/>
                  </div>
                  <small>{item.floor_number?item.floor_number+' 楼 · ':''}{item.location?item.location+' · ':''}{item.device_id}{item.collecting&&item.power!=null?` · ${number(item.power,1)} W`:''}</small>
                </div>
                <div className="pilot-actions">
                  <button className="pilot-button" onClick={()=>{selectDevice(item.device_id);navigate('overview');}}>查看</button>
                  <button className="pilot-button" onClick={()=>setBindingEdit(item)}>编辑机位</button>
                  <button className="pilot-button" onClick={()=>setSticker(item)}><QrCode size={16}/>二维码</button>
                  <button className="pilot-button pilot-button-danger" disabled={busy} onClick={()=>{
                    if(!window.confirm(`移除「${item.name}」的网页绑定？历史记录会保留。`))return;
                    void action(async()=>{
                      const result=await api('/pilot/binding','DELETE',{device_id:item.device_id});
                      if(bindingEdit?.device_id===item.device_id)setBindingEdit(null);
                      if(binding?.device_id===item.device_id)selectDevice(result.bindings[0]?.device_id??'');
                      setTick(x=>x+1);setMessage('洗衣机绑定已移除');
                    });
                  }}>移除</button>
                </div>
              </li>;
            })}</ul>}
            <BindingForm busy={busy} key={bindingEdit?.device_id??`new-${devices.length}`} binding={bindingEdit} suggestion={nextWasherSuggestion(devices)} save={value=>void action(async()=>{
              if(!bindingEdit&&devices.some(item=>item.device_id===value.device_id))throw Error('该设备已绑定，请使用编辑机位。');
              await api('/pilot/binding','PUT',{device_id:value.device_id,name:value.name,floor_number:value.floor_number,location:value.location});
              if(value.issueKey){
                const issued=await api('/collector/bind','POST',{device_id:value.device_id,note:`${value.name} 上传密钥`});
                setIssuedOnAdd({device_id:value.device_id,name:value.name,key:issued.key});
                setMessage(`已新增「${value.name}」并生成专属采集密钥，请及时复制保存。`);
              } else {
                setMessage(bindingEdit?`已更新「${value.name}」`:`已新增「${value.name}」，顶部状态墙已同步显示`);
              }
              selectDevice(value.device_id);setBindingEdit(null);setTick(x=>x+1);
            })}/>
            {bindingEdit&&<button className="pilot-button pilot-edit-cancel" onClick={()=>setBindingEdit(null)}>取消编辑机位</button>}
            {issuedOnAdd&&<div className="pilot-key-issued">
              <p className="pilot-hint"><strong>{issuedOnAdd.name}（{issuedOnAdd.device_id}）</strong>专属采集密钥（仅显示一次，请复制到对应树莓派）：</p>
              <div className="pilot-form">
                <input readOnly value={issuedOnAdd.key} aria-label="新洗衣机采集密钥"/>
                <button type="button" className="pilot-button" onClick={()=>{navigator.clipboard?.writeText(issuedOnAdd.key);setMessage('采集密钥已复制');}}><Copy size={15}/>复制密钥</button>
                <button type="button" className="pilot-button" onClick={()=>setIssuedOnAdd(null)}>关闭</button>
              </div>
            </div>}
          </section>
          <AlertSettingsPanel api={api}/>
          <CollectorKeyPanel api={api} busy={busy} notify={setMessage} setError={setError} onRefresh={()=>setTick(x=>x+1)}/>
          <MembersPanel editors={editors} busy={busy} save={next=>void action(async()=>{
            const res=await api('/pilot/members','PUT',{editors:next});setEditors(res.editors);setMessage('协作成员名单已更新');
          })}/>
        </>}
        <section className="pilot-panel">
          <h2><Cloud size={19}/> 上传诊断</h2>
          <dl className="pilot-metrics">
            <div><dt>{gatewayName}</dt><dd>{cloud}</dd></div>
            <div><dt>最后采集</dt><dd>{stamp(collected)}</dd></div>
            <div><dt>最后成功上传</dt><dd>{stamp(uploaded)}</dd></div>
            <div><dt>待补传读数</dt><dd>{diagnostic?number(diagnostic.pending,0)+' 条':'未上报'}{diagnostic&&!report?.gateway_online&&<small>上次报告</small>}</dd></div>
            <div><dt>最后网关报告</dt><dd>{stamp(diagnostic?.reported_at)}</dd></div>
          </dl>
          <p className="pilot-hint">{connected}。{simulated?'电脑模拟数据，未控制实物插座':diagnostic?.mode==='pi-hotspot'?'方案 1 · 树莓派开热点':diagnostic?.mode==='socket-wifi'?'方案 2 · 树莓派连接插座热点':'联网方案未上报'}。</p>
        </section>
        {binding&&<section className="pilot-panel"><h2>补记洗程</h2><p className="pilot-hint">按现场记录填写开始和结束时间。保存后可在下方洗程曲线上直接点击时间点标注阶段。</p><ManualCycle save={saveCycle}/></section>}
      </> : <>
        <section className="pilot-hero" aria-label="运行与用电概览">
          <div className="pilot-hero-state" data-tone={status.tone}>
            <span className="pilot-overline"><WashingMachine size={17}/> {simulated?'模拟状态 · 仅供测试':'当前运行状态'}</span>
            <strong><i aria-hidden="true"/>{simulated&&status.tone==='idle'?'模拟空闲':simulated&&status.tone==='running'?'模拟运行':status.label}</strong>
            {current==='running'&&runMinutes!==null&&<p className="pilot-elapsed">已洗 {runMinutes} 分钟{cycle?.outcome==='active'&&cycle.eta?` · ${etaSummary(cycle.eta)}`:''}</p>}
            <p>{report?.state_at?`${simulated?'模拟读数':report.state_source==='power_fallback'?'按当前功率推断':'规则判断'} · ${stamp(report.state_at)} 更新`:'等待有效状态上报'}</p>
            {currentPhase?<p>最近标注阶段 · {phases[currentPhase.phase]}</p>:current==='running'&&cycle?.outcome==='active'&&cycle.auto_phases?.current_phase&&<p>自动识别阶段 · {autoPhaseNames[cycle.auto_phases.current_phase]??cycle.auto_phases.current_phase}</p>}
            {binding&&!sample&&<button type="button" className="pilot-button pilot-sticker-button" onClick={()=>setSticker(binding)}><QrCode size={16}/>生成本机二维码</button>}
          </div>
          <div className="pilot-hero-energy"><span className="pilot-overline"><Zap size={17}/> {date===today?'今日用电':'当日用电'}</span>
            <strong>{number(stats?.kwh,3)} <small>kWh</small></strong>
            <p>{stats?.kwh!=null?precision(stats):'暂无可统计区间'}</p>
          </div>
          <div className="pilot-hero-live"><span>{gatewayName} <b>{cloud}</b></span><span>插座供电 <b>{simulated?'不适用':relay}</b></span><span>有功功率 <b>{report?.collecting?number(report.live?.power,1)+' W':'—'}{!simulated&&report?.collecting&&report.live?.quality==='reference'?'（参考）':''}</b></span></div>
        </section>
        {auth&&!sample&&report&&!binding&&<div className="pilot-panel pilot-access"><div><h2>还未绑定洗衣机</h2><p className="pilot-hint">绑定插座设备编号后即可查看该设备的用电记录。</p></div><button className="pilot-button pilot-primary" onClick={()=>navigate('management')}>去绑定 <ArrowRight size={16}/></button></div>}
        <section className="pilot-panel pilot-anchor" id="usage" tabIndex={-1}>
          <div className="pilot-panel-head">
            <div><h2><Activity size={19}/> 用电统计</h2><p className="pilot-hint">有功功率曲线</p></div>
            <label className="pilot-date">用电日期<input aria-label="用电日期" type="date" required max={today} value={date} onChange={e=>{if(e.target.value)setDate(e.target.value);}}/></label>
          </div>
          {stats&&<div className="pilot-panel-head pilot-usage-meta">
            <p className="pilot-hint">{date===today?'今日':'当日'}记录用电 <strong>{number(stats.kwh,3)} kWh</strong>{stats.simulation==='only'?' · 模拟数据':stats.simulation==='mixed'?' · 含模拟数据':''}</p>
            <div className="pilot-actions">
            {stats&&<span className="pilot-badge">{stats.missing_seconds>0?`缺失 ${runtime(stats.missing_seconds)}`:'记录完整'}</span>}
            {!sample&&binding&&<button className="pilot-button" onClick={()=>setTick(x=>x+1)}>更新曲线</button>}
            </div></div>}
          <PowerChart chart={sameDay?report?.chart:undefined} start={chartStart} end={chartStart+86_400_000}/>
          {stats&&<p className="pilot-hint">有效记录覆盖 {runtime(stats.covered_seconds)} · 最近采集 {stamp(collected)}</p>}
        </section>
      </>}
      {!overview&&!impact&&(binding||!manage)&&<section className="pilot-panel pilot-anchor" id="cycles" tabIndex={-1}>
        <div className="pilot-panel-head"><h2><Clock3 size={19}/> 洗程记录</h2>{!!report?.list?.length&&<select aria-label="选择洗程"
          value={cycleId||cycle?.id||''} onChange={e=>{setCycleId(e.target.value);setPickedTime('');}}>
          {report.list.map(c=><option key={c.id} value={c.id}>{stamp(c.started_at)} · {outcome[c.outcome]}</option>)}
          {cycle&&!report.list.some(c=>c.id===cycle.id)&&<option value={cycle.id}>{stamp(cycle.started_at)}</option>}
        </select>}</div>
        {cycle?<>
          <dl className="pilot-metrics">
            <div><dt>开始</dt><dd>{stamp(cycle.started_at)}</dd></div>
            <div><dt>结束</dt><dd>{cycle.ended_at?stamp(cycle.ended_at):'未知'}</dd></div>
            <div><dt>洗程状态</dt><dd>{outcome[cycle.outcome]}<small>{cycle.source==='manual'?'人工记录':'规则推断'}</small></dd></div>
            <div><dt>记录用电</dt><dd>{number(cycle.energy.kwh,3)} kWh<small>{cycle.energy.kwh!=null?precision(cycle.energy):'暂无可统计区间'}</small></dd></div>
            <div><dt>所选程序</dt><dd>{cycle.program?programs[cycle.program]:'未知'}{cycle.program&&<small>人工标注{cycle.updated_by?` · ${cycle.updated_by}`:''}</small>}</dd></div>
          </dl>
          <PowerChart chart={cycle.chart} start={cycle.started_at} end={Math.min(cycle.ended_at??report!.now,cycle.started_at+86_400_000)} marks={cycle.marks}
            onPickTime={manage?(ts=>{setPickedTime(localInput(ts));setMessage(`已选中曲线时间 ${stamp(ts)}，可直接保存阶段标注`);}):undefined}/>
          <p className="pilot-hint">缺失 {runtime(cycle.energy.missing_seconds)} · 阶段 {cycle.marks.length?cycle.marks.map(m=>`${time(m.timestamp)} ${phases[m.phase]}`).join(' / ')+'（人工标注）':'未知'}</p>
          {activeAutoPhases(cycle.auto_phases).length>0&&<p className="pilot-hint">自动阶段识别（净功率规则，基线 {number(cycle.auto_phases?.idle_w,1)} W）：{activeAutoPhases(cycle.auto_phases).map(s=>`${time(s.start)} ${autoPhaseNames[s.phase]??s.phase}（${runtime(s.duration_s)}）`).join(' → ')}</p>}
          {manage&&<CycleLabels key={cycle.id+':'+cycle.program} cycle={cycle} pickedTime={pickedTime} save={saveCycle}/>}
        </>:<p className="pilot-hint">暂无完整洗程。可在管理区按实际开始和结束时间补记。</p>}
      </section>}
      {manage&&<section className="pilot-panel pilot-admin-links">
        <h2>更多入口</h2>
        {isOwner&&<a className="pilot-button" href="/?admin=1#data"><Plug size={16}/>树莓派接入与 CSV</a>}
        <a className="pilot-button" href="/?admin=1#learning"><ArrowDownToLine size={16}/>波形样本与标注</a>
        <button className="pilot-button" onClick={()=>void action(async()=>{await api('/auth/logout','POST');setAuth(false);setEditors([]);setTick(x=>x+1);navigate('overview');})}>退出登录</button>
      </section>}
    </main>
    </div>
  </div>;
}
