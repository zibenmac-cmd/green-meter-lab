import { MeterSource } from './meter-source';
import React,{useCallback,useEffect,useMemo,useRef,useState}from'react';
import{createRoot}from'react-dom/client';
import{Zap,LayoutDashboard,Plug,ChartNoAxesCombined,Leaf,Database,Settings,ArrowUpRight,ArrowRight,Download,Upload,ChevronRight,ChevronLeft,CalendarDays,Wifi,WifiOff,Activity,Plus,X,Check,RefreshCw,Info,LockKeyhole,Copy,Clock3,Flame,Sparkles,Lightbulb,Monitor,Wind,Droplets,Target,LogOut,Menu,TriangleAlert,Cloud,Cpu,Building2,Trophy,ClipboardCheck,RotateCw,Trash2}from'lucide-react';
import{CONFIG,DAY,dayKey,demoData,analyseRows,recommendations,csvRows,toCSV,dateRange}from'../lib/energy-v2.mjs';
import{stateName,labelKey}from'../lib/learning-v2.mjs';
import{forecastPower}from'../lib/power-forecast.mjs';
import'./style.css';
import{useCampus,ScopeBar,CampusManagement,LocationAnalysis,Effects,Community}from'./campus';
import{demoScopedStats}from'../lib/campus-v21.mjs';
import './workspace.css';
import Pilot from './pilot';
import AdminSignIn, { authStatusPath, type AuthStatus } from './admin-sign-in';
import { D1_QUOTA_COOLDOWN_MS, formatApiError, isQuotaError } from './quota-guard';
const fmt=(n:any,d=2)=>n==null||!Number.isFinite(n)?'—':Number(n).toLocaleString('zh-CN',{maximumFractionDigits:d,minimumFractionDigits:d});
const pct=(n:number,den:number)=>den>0?Math.min(100,n/den*100):0;
const ago=(n:number)=>dayKey(Date.now()-n*DAY);
const clock=(t:any)=>t?new Date(t).toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'}):'尚无记录';
async function api(path:string,method='GET',data?:any):Promise<any>{const r=await fetch('/api'+path,{method,headers:data?{'Content-Type':'application/json'}:undefined,body:data?JSON.stringify(data):undefined});const b:any=await r.json();if(!r.ok)throw Error(formatApiError(b.error||'请求失败'));return b;}
function download(content:string,name:string,type='text/csv;charset=utf-8'){const url=URL.createObjectURL(new Blob([content],{type})),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),500)}
const NAV=[
 {id:'overview',name:'总览仪表板',en:'OVERVIEW',group:'监测与分析',icon:LayoutDashboard,description:'查看所选范围的用电、费用估算与趋势。'},
 {id:'monitor',name:'实时监测',en:'LIVE MONITOR',group:'监测与分析',icon:Activity,description:'查看最新设备状态、功率与原始波形。'},
 {id:'devices',name:'用电分析',en:'ENERGY ANALYSIS',group:'监测与分析',icon:ChartNoAxesCombined,description:'对比电器耗电、运行时长与大功率使用情况。'},
 {id:'campus',name:'楼层与设备',en:'DEVICES',group:'设备与学习',icon:Building2,description:'管理楼层、设备归属及计量范围。'},
 {id:'learning',name:'电器学习',en:'APPLIANCE LEARNING',group:'设备与学习',icon:Plug,description:'采集独立状态样本，验证后进行参考识别。'},
 {id:'effects',name:'节电效果',en:'SAVING EFFECT',group:'节电管理',icon:ClipboardCheck,description:'比较基准期与措施期的有效观测。'},
 {id:'insights',name:'优化建议',en:'RECOMMENDATIONS',group:'节电管理',icon:Leaf,description:'根据已有记录找到可以改善的用电习惯。'},
 {id:'community',name:'排行与活动',en:'ACTIVITIES',group:'节电管理',icon:Trophy,description:'查看楼层节电表现，管理活动与参与记录。'},
 {id:'data',name:'数据与接入',en:'DATA',group:'数据与设置',icon:Database,description:'接入树莓派网关、导入历史记录与查看接收状态。'},
 {id:'settings',name:'设置',en:'SETTINGS',group:'数据与设置',icon:Settings,description:'调整电价、排放系数及分析阈值。'}
];
const isAdminView = new URLSearchParams(location.search).get('admin') === '1';
const visibleNav = isAdminView ? NAV.filter(n=>['data','learning'].includes(n.id)) : NAV;
const NAV_GROUPS=['监测与分析','设备与学习','节电管理','数据与设置'].filter(group=>visibleNav.some(n=>n.group===group));
const COLORS=['#2b7056','#a8bd87','#dfa66d','#79a69c','#aebbb0','#d3dbd0'];
function Panel({title,caption,action,children,className=''}:any){return <section className={'panel '+className}><div className="panel-head"><div><h2>{title}</h2>{caption&&<p>{caption}</p>}</div>{action}</div>{children}</section>}
function Empty({title='还没有真实用电记录',text='接入树莓派网关或导入 CSV，即可查看用电记录。',action}:any){return <div className="empty"><div className="empty-icon"><Plug size={28}/></div><h3>{title}</h3><p>{text}</p>{action}</div>}
function Chart({values,labels,kind='line',unit='kWh',color='#2c7255',future=false,paired=false}:any){const[hover,setHover]=useState<number|null>(null);const w=760,h=234,left=45,right=15,top=18,bottom=195,max=Math.max(1,...values.filter(Number.isFinite))*1.16;const xx=(j:number)=>left+(j+.5)*(w-left-right)/Math.max(1,values.length),yy=(n:number)=>bottom-n/max*(bottom-top);let path='',segment=false;values.forEach((v:any,j:number)=>{if(!Number.isFinite(v)){segment=false;return}path+=(segment?'L':'M')+xx(j)+','+yy(v)+' ';segment=true});const id=React.useId().replaceAll(':','');return <div className="chart"><svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={unit+'趋势图'} onMouseLeave={()=>setHover(null)} onMouseMove={e=>{const r=e.currentTarget.getBoundingClientRect(),x=(e.clientX-r.left)/r.width*w;setHover(Math.max(0,Math.min(values.length-1,Math.floor((x-left)/(w-left-right)*values.length))))}}><defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={color} stopOpacity=".17"/><stop offset="1" stopColor={color} stopOpacity="0"/></linearGradient></defs>{[0,.25,.5,.75,1].map(f=><g key={f}><line x1={left} x2={w-right} y1={bottom-f*(bottom-top)} y2={bottom-f*(bottom-top)} stroke="#e5e9e0" strokeDasharray="3 5"/><text x={left-10} y={bottom-f*(bottom-top)+4} textAnchor="end">{fmt(max*f,max<8?1:0)}</text></g>)}{kind==='bars'?values.map((v:any,j:number)=>Number.isFinite(v)&&<g key={j}><rect x={xx(j)-Math.min(20,260/values.length)} y={yy(v)} width={Math.min(40,520/values.length)} height={bottom-yy(v)} rx="5" fill={paired?(j%2?'#d9ac77':color):j===values.length-1?'#c2d5a1':color} opacity={hover!==null&&j!==hover ? 0.45 : 1}/></g>):<>{values.length>1&&values.every(Number.isFinite)&&<path d={path+`L${xx(values.length-1)},${bottom} L${xx(0)},${bottom}Z`} fill={`url(#${id})`}/>}<path d={path} stroke={color} fill="none" strokeWidth="2.4" strokeDasharray={future?'6 4':undefined} strokeLinejoin="round"/></>}{labels.map((l:string,j:number)=>(paired?j%2===0:(j%Math.max(1,Math.ceil(labels.length/7))===0||j===labels.length-1))&&<text key={j} x={xx(j)} y={220} textAnchor="middle">{l}</text>)}{hover!=null&&Number.isFinite(values[hover])&&<><line x1={xx(hover)} x2={xx(hover)} y1={top} y2={bottom} stroke="#9aaf98" strokeDasharray="3 3"/><circle cx={xx(hover)} cy={yy(values[hover])} r="4" fill={color}/></>}</svg>{hover!=null&&Number.isFinite(values[hover])&&<div className="chart-tip">{labels[hover]} · {fmt(values[hover])} {unit}</div>}{!values.some(Number.isFinite)&&<div className="chart-empty">等待有效数据</div>}</div>}
function Wave({values,color}:any){const a=Array.isArray(values)?values:[],min=Math.min(...a,0),max=Math.max(...a,1),y=(n:number)=>145-(n-min)/(max-min)*125;return <svg className="wave" viewBox="0 0 600 170" role="img" aria-label="原始 ADC 波形"><line x1="45" x2="590" y1={y(0)} y2={y(0)} stroke="#dce5d8" strokeDasharray="4 5"/><text x="4" y="24">{fmt(max,0)}</text><text x="4" y="145">{fmt(min,0)}</text><path d={a.map((n:number,j:number)=>(j?'L':'M')+(45+j/127*545)+','+y(n)).join(' ')} fill="none" stroke={color} strokeWidth="2"/></svg>}

type GatewayKeyItem = {
  id:string;
  device_id:string;
  device_name:string|null;
  pilot_bound:boolean;
  created_at:number|null;
  key_hint:string;
  note:string|null;
  scope:string;
  last_upload_at:number|null;
  gateway_online:boolean;
};

type GatewayCredential = {
  id?:string;
  device_id:string;
  key:string;
  key_hint?:string;
  note?:string|null;
  created_at?:number;
  revoked_previous?:number;
};

type GatewayDeviceItem = {
  device_id:string;
  name:string;
  registered:boolean;
  registered_name:string|null;
  kind:'appliance'|'floor'|null;
  created_at:number|null;
  floor_number:number|null;
  pilot_bound:boolean;
  pilot_name:string|null;
  key_count:number;
  key_hints:string[];
  unkeyed_active:boolean;
  gateway_online:boolean;
  collecting:boolean;
  power:number|null;
  data_source?:string;
  quality:string|null;
  state:string;
  connection:string|null;
  mode:string|null;
  pending:number|null;
  last_reading_at:number|null;
  last_gateway_at:number|null;
  last_upload_at:number|null;
};

type GatewaySummary = {
  total_devices:number;
  online_meters:number;
  collecting_meters:number;
  registered_devices:number;
  pilot_bound_devices:number;
  dedicated_keys:number;
  legacy_key_configured:boolean;
};

const GATEWAY_STATES:Record<string,string> = {
  running:'运行中',
  standby:'待机',
  off:'关闭',
  unknown:'状态未知',
};

function GatewaySetup({enabled,openSetup,busy,run,notify,onRefresh}:{
  enabled:boolean;
  openSetup:()=>void;
  busy:boolean;
  run:(fn:()=>Promise<void>)=>Promise<void>;
  notify:(message:string)=>void;
  onRefresh:()=>void;
}) {
  const [deviceId,setDeviceId]=useState('');
  const [note,setNote]=useState('');
  const [replaceExisting,setReplaceExisting]=useState(false);
  const [credential,setCredential]=useState<GatewayCredential|null>(null);
  const [keys,setKeys]=useState<GatewayKeyItem[]>([]);
  const [devices,setDevices]=useState<GatewayDeviceItem[]>([]);
  const [summary,setSummary]=useState<GatewaySummary|null>(null);
  const [legacyConfigured,setLegacyConfigured]=useState(false);
  const [keysAccessible,setKeysAccessible]=useState(false);
  const [renamingId,setRenamingId]=useState<string|null>(null);
  const [renameValue,setRenameValue]=useState('');
  const deviceInputRef=useRef<HTMLInputElement>(null);

  const loadKeys=useCallback(async()=>{
    if(!enabled)return;
    try{
      const r=await fetch('/api/collector/keys');
      if(r.status===403||r.status===401){setKeysAccessible(false);return;}
      if(!r.ok)return;
      const b:any=await r.json();
      setKeys(Array.isArray(b?.keys)?b.keys:[]);
      setDevices(Array.isArray(b?.devices)?b.devices:[]);
      setSummary(b?.summary??null);
      setLegacyConfigured(Boolean(b?.legacy_key_configured));
      setKeysAccessible(true);
    }catch{
      // ignore transient network errors on initial background key listing
    }
  },[enabled]);

  useEffect(()=>{void loadKeys();},[loadKeys]);

  async function copyKey() {
    if (!credential) return;
    try {
      await navigator.clipboard.writeText(credential.key);
      notify('已复制采集密钥');
    } catch {
      notify('请选中密钥并手动复制');
    }
  }

  function downloadKeyTxt(item: GatewayCredential) {
    const content = [
      `设备编号: ${item.device_id}`,
      `采集密钥: ${item.key}`,
      `备注: ${item.note || '无'}`,
      `签发时间: ${clock(item.created_at ?? Date.now())}`,
      `站点地址: ${location.origin}`,
    ].join('\r\n');
    download(content, `${item.device_id}-key.txt`, 'text/plain;charset=utf-8');
  }

  function revokeKey(item: GatewayKeyItem) {
    const warn = (item.gateway_online || item.pilot_bound)
      ? `警告：设备「${item.device_id}」${item.gateway_online ? '当前正在在线上传' : '已绑定洗衣机看板'}，吊销该密钥（${item.key_hint}）将立即导致对应设备停止上传数据！确认吊销？`
      : `确认吊销设备「${item.device_id}」的采集密钥（${item.key_hint}）？吊销后无法恢复。`;
    if (!window.confirm(warn)) return;
    void run(async () => {
      await api('/collector/keys', 'DELETE', { id: item.id });
      await loadKeys();
      notify(`已吊销 ${item.device_id} 的采集密钥`);
    });
  }

  function revokeLegacy() {
    if (!window.confirm('确认吊销旧版通用采集密钥？使用该通用密钥的设备将立即停止上传数据。')) return;
    void run(async () => {
      await api('/collector/keys', 'DELETE', { legacy: true });
      await loadKeys();
      notify('已吊销旧版通用采集密钥');
    });
  }

  function submitRename(e: React.FormEvent, targetId: string) {
    e.preventDefault();
    void run(async () => {
      await api('/collector/devices', 'POST', { device_id: targetId, name: renameValue.trim() });
      setRenamingId(null);
      setRenameValue('');
      await loadKeys();
      onRefresh();
      notify(`已更新 ${targetId} 的设备名称`);
    });
  }

  function togglePilot(item: GatewayDeviceItem) {
    if (item.kind === 'floor') return;
    if (item.pilot_bound && !window.confirm(`确认解绑「${item.name}」（${item.device_id}）的洗衣机看板？历史记录会保留。`)) return;
    void run(async () => {
      if (item.pilot_bound) {
        await api('/pilot/binding', 'DELETE', { device_id: item.device_id });
        notify(`已解绑 ${item.device_id} 的洗衣机看板`);
      } else {
        await api('/pilot/binding', 'PUT', { device_id: item.device_id, name: item.name });
        notify(`已将 ${item.device_id} 绑定到洗衣机看板`);
      }
      await loadKeys();
      onRefresh();
    });
  }

  function removeDevice(item: GatewayDeviceItem) {
    const keyNote = item.key_count > 0 ? `并吊销其 ${item.key_count} 个专属密钥` : '';
    if (!window.confirm(`确认移除闲置设备「${item.name}」（${item.device_id}）的台账与在线快照${keyNote}？历史电量记录 readings_v2 会保留。`)) return;
    void run(async () => {
      await api('/collector/devices', 'DELETE', { device_id: item.device_id });
      await loadKeys();
      onRefresh();
      notify(`已移除闲置设备记录 ${item.device_id}`);
    });
  }

  return <div className="form-body gateway-setup">
    <ol className="gateway-steps">
      <li>树莓派连接校园网，USB 无线网卡连接插座热点。</li>
      <li>在统一台账查看运行电表、设备登记与看板绑定，或输入设备编号签发专属采集密钥。</li>
      <li>在树莓派网关配置向导中启用 Cloudflare 同步，填写本站地址和采集密钥。</li>
    </ol>
    {enabled&&keysAccessible&&summary&&<div className="gateway-summary-grid">
      <div><span>在线运行电表</span><strong>{summary.online_meters} <small>台</small></strong><small>采集中 {summary.collecting_meters} 台</small></div>
      <div><span>已注册 / 发现设备</span><strong>{summary.total_devices} <small>台</small></strong><small>已登记 {summary.registered_devices} 台</small></div>
      <div><span>看板已绑定</span><strong>{summary.pilot_bound_devices} <small>台</small></strong><small>洗衣机监测展示</small></div>
      <div><span>专属密钥</span><strong>{summary.dedicated_keys} <small>个</small></strong><small>通用旧密钥：{legacyConfigured?'已启用':'未启用'}</small></div>
    </div>}
    {enabled?<form className="gateway-form gateway-form-rich" onSubmit={e=>{
      e.preventDefault();
      void run(async()=>{
        const result=await api('/collector/bind','POST',{
          device_id:deviceId.trim(),
          note:note.trim(),
          replace_existing:replaceExisting,
        });
        setCredential(result);
        setDeviceId('');
        setNote('');
        setReplaceExisting(false);
        await loadKeys();
        onRefresh();
        notify(result.revoked_previous?`已为 ${result.device_id} 轮换密钥（吊销 ${result.revoked_previous} 个旧密钥）`:'设备专用密钥已生成，请复制到对应采集程序。');
      });
    }}>
      <div className="form-pair">
        <label>设备编号
          <input ref={deviceInputRef} value={deviceId} onChange={e=>setDeviceId(e.target.value)}
            placeholder="例如 company-pi-01（请勿误填现场运行编号）" required maxLength={64}
            pattern={"[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}"} autoComplete="off" spellCheck={false}/>
        </label>
        <label>密钥备注（可选）
          <input value={note} onChange={e=>setNote(e.target.value)} maxLength={60}
            placeholder="可选备注，如：公司测试树莓派"/>
        </label>
      </div>
      <div className="gateway-form-actions">
        <label className="gateway-check">
          <input type="checkbox" checked={replaceExisting} onChange={e=>setReplaceExisting(e.target.checked)}/>
          同时吊销该设备编号下的旧密钥（轮换）
        </label>
        <button className="button primary" disabled={busy}><LockKeyhole size={15}/>生成采集密钥</button>
      </div>
    </form>:<button className="button primary" onClick={openSetup}><LockKeyhole size={15}/>进入真实记录配置</button>}
    {enabled&&credential&&<div className="gateway-key">
      <label>设备 {credential.device_id} 的采集密钥
        <input value={credential.key} onFocus={e=>e.currentTarget.select()} readOnly spellCheck={false}/>
      </label>
      <div className="button-row">
        <button type="button" className="button" onClick={()=>void copyKey()}><Copy size={14}/>复制密钥</button>
        <button type="button" className="button" onClick={()=>downloadKeyTxt(credential)}><Download size={14}/>下载密钥存档</button>
        <button type="button" className="text-button" onClick={()=>setCredential(null)}>隐藏密钥</button>
      </div>
      <p>离开此页后密钥将隐藏，请先保存到对应采集程序。</p>
    </div>}
    {enabled&&keysAccessible&&<div className="gateway-key-list-wrap">
      <div className="gateway-list-head">
        <h3>设备与电表统一台账</h3>
        <button type="button" className="button" disabled={busy} onClick={()=>void loadKeys()}><RefreshCw size={13}/>刷新台账</button>
      </div>
      {devices.length===0?<p className="helper">暂未发现任何设备或运行电表。</p>:
      <ul className="gateway-key-list">
        {devices.map(item=><li key={item.device_id} className="gateway-key-item">
          <div className="gateway-key-meta">
            <div className="gateway-key-title">
              <strong>{item.device_id}</strong>
              <MeterSource source={item.data_source}/>
              {item.name&&item.name!==item.device_id&&<span>{item.name}</span>}
              {item.collecting
                ?<span className="tag gateway-tag-online">在线采集中 · {item.power!=null?`${fmt(item.power,1)} W`:'—'}</span>
                :item.gateway_online
                ?<span className="tag gateway-tag-online">网关在线</span>
                :<span className="tag">离线</span>}
              <span className="tag">
                {item.kind==='floor'?'楼层总表':item.registered?'已注册插座':'未登记'}
                {item.floor_number!=null?` · 第 ${item.floor_number} 层`:''}
              </span>
              {item.pilot_bound&&<span className="tag">看板已绑定</span>}
              {item.key_count>0
                ?<span className="tag">专属密钥 {item.key_count} 个</span>
                :item.unkeyed_active&&legacyConfigured
                ?<span className="tag amber">无专属密钥（可能使用通用旧密钥）</span>
                :<span className="tag">无专属密钥</span>}
            </div>
            <div className="gateway-key-details">
              <span>显示名称：{item.name}</span>
              <span>状态：{GATEWAY_STATES[item.state]??item.state}</span>
              {item.mode&&<span>联网：{item.mode==='pi-hotspot'?'方案1·热点':item.mode==='socket-wifi'?'方案2·插座WiFi':item.mode}</span>}
              {!item.mode&&item.connection&&<span>连接：{item.connection}</span>}
              {item.pending!=null&&<span>待补传：{item.pending} 条</span>}
              <span>最近上报：{item.last_upload_at?clock(item.last_upload_at):'尚无上传'}</span>
            </div>
            {renamingId===item.device_id&&<form className="gateway-rename-form" onSubmit={e=>submitRename(e,item.device_id)}>
              <input required maxLength={32} value={renameValue} onChange={e=>setRenameValue(e.target.value)} aria-label="设备名称"/>
              <button className="button primary" disabled={busy}>保存名称</button>
              <button type="button" className="button" onClick={()=>{setRenamingId(null);setRenameValue('');}}>取消</button>
            </form>}
          </div>
          <div className="button-row">
            <button type="button" className="button" disabled={busy} onClick={()=>{setRenamingId(item.device_id);setRenameValue(item.name);}}>改名</button>
            <button type="button" className="button" disabled={busy} onClick={()=>{
              setDeviceId(item.device_id);
              setReplaceExisting(item.key_count>0);
              deviceInputRef.current?.scrollIntoView({behavior:'smooth',block:'center'});
              deviceInputRef.current?.focus();
            }}><RotateCw size={13}/>{item.key_count>0?'轮换密钥':'签发密钥'}</button>
            {item.kind!=='floor'&&<button type="button" className="button" disabled={busy} onClick={()=>togglePilot(item)}>
              {item.pilot_bound?'解绑看板':'绑定看板'}
            </button>}
            {!item.gateway_online&&!item.pilot_bound&&<button type="button" className="button gateway-danger" disabled={busy} onClick={()=>removeDevice(item)}>
              <Trash2 size={13}/>移除闲置记录
            </button>}
          </div>
        </li>)}
      </ul>}
    </div>}
    {enabled&&keysAccessible&&<div className="gateway-key-list-wrap">
      <h3>已签发采集密钥明细</h3>
      {keys.length===0&&!legacyConfigured?<p className="helper">暂未签发采集密钥。</p>:
      <ul className="gateway-key-list">
        {keys.map(item=><li key={item.id} className="gateway-key-item">
          <div className="gateway-key-meta">
            <div className="gateway-key-title">
              <strong>{item.device_id}</strong>
              {item.device_name&&item.device_name!==item.device_id&&<span>{item.device_name}</span>}
              {item.pilot_bound&&<span className="tag">看板已绑定</span>}
              {item.gateway_online&&<span className="tag gateway-tag-online">在线上传中</span>}
            </div>
            <div className="gateway-key-details">
              <span>摘要 <code>{item.key_hint}</code></span>
              {item.note&&<span>备注：{item.note}</span>}
              <span>签发：{clock(item.created_at)}</span>
              <span>最近上传：{item.last_upload_at?clock(item.last_upload_at):'尚无上传'}</span>
            </div>
          </div>
          <div className="button-row">
            <button type="button" className="button" disabled={busy} onClick={()=>{
              setDeviceId(item.device_id);
              setNote(item.note||'');
              setReplaceExisting(true);
              deviceInputRef.current?.scrollIntoView({behavior:'smooth',block:'center'});
              deviceInputRef.current?.focus();
            }}><RotateCw size={13}/>轮换</button>
            <button type="button" className="button gateway-danger" disabled={busy} onClick={()=>revokeKey(item)}>
              <Trash2 size={13}/>吊销
            </button>
          </div>
        </li>)}
        {legacyConfigured&&<li className="gateway-key-item gateway-key-item-legacy">
          <div className="gateway-key-meta">
            <div className="gateway-key-title">
              <strong>旧版通用采集密钥</strong>
              <span className="tag amber">不限设备编号</span>
            </div>
            <div className="gateway-key-details">
              <span>兼容旧版 <code>ingest_key_hash</code>；建议迁移为单设备密钥后吊销。</span>
            </div>
          </div>
          <div className="button-row">
            <button type="button" className="button gateway-danger" disabled={busy} onClick={revokeLegacy}>
              <Trash2 size={13}/>吊销通用密钥
            </button>
          </div>
        </li>}
      </ul>}
    </div>}
  </div>
}

function App(){
 const[tab,setTab]=useState(()=>visibleNav.some(n=>n.id===location.hash.slice(1))?location.hash.slice(1):isAdminView?'data':'overview'),[mode,setMode]=useState<'demo'|'real'>(()=>isAdminView||localStorage.getItem('gml-mode')==='real'?'real':'demo'),[from,setFrom]=useState(ago(6)),[to,setTo]=useState(ago(0)),[preset,setPreset]=useState('7'),[cfg,setCfg]=useState<any>(CONFIG),[draft,setDraft]=useState<any>(CONFIG),[server,setServer]=useState<any>(null),[catalog,setCatalog]=useState<any[]>([]),[learn,setLearn]=useState<any>({captures:[]}),[realLive,setRealLive]=useState<any>({devices:[],recent:[]}),[auth,setAuth]=useState(false),[login,setLogin]=useState(false),[authStatus,setAuthStatus]=useState<AuthStatus|null>(null),[error,setError]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[tick,setTick]=useState(0),[now,setNow]=useState(Date.now()),[name,setName]=useState(''),[rated,setRated]=useState(''),[selected,setSelected]=useState(''),[state,setState]=useState('running'),[highOnly,setHighOnly]=useState(false),[showMenu,setShowMenu]=useState(false),[importState,setImportState]=useState('unknown'),[importAppliance,setImportAppliance]=useState(''),[scope,setScope]=useState<{floor:string;level:'appliance'|'floor'}>({floor:'',level:'appliance'});
 const demo=useMemo(()=>demoData(Date.now(),31),[]),demoStats=useMemo<any>(()=>{try{return analyseRows(demo.rows,demo.appliances,from,to,cfg)}catch(e){return{daily:[],appliances:[],kwh:0,covered_seconds:0,error:(e as Error).message}}},[demo,from,to,cfg]);
 const quotaPausedUntil=useRef(0);
 const fullDemo=useMemo(()=>analyseRows(demo.rows,demo.appliances,ago(30),ago(0),cfg),[demo,cfg]);
 const campus=useCampus({mode,auth,tick,scope,api,base:fullDemo,refreshRoot:()=>setTick(x=>x+1),tab}),scopedDemo=useMemo(()=>demoScopedStats(demoStats,campus.roster,scope),[demoStats,campus.roster,scope]);
 const stats=mode==='demo'?scopedDemo:server||{daily:[],appliances:[],locations:[],kwh:0,reference_kwh:0,covered_seconds:0,peak:0,records:0,gaps:0,resets:0},appliances=mode==='demo'?demo.appliances:catalog,observed=[...(stats.appliances||[])].sort((a:any,b:any)=>b.kwh-a.kwh),list=observed.filter((a:any)=>!highOnly||Math.max(a.rated_power||0,a.peak)>=cfg.threshold),insights=recommendations({...stats,appliances:scope.level==='floor'?(stats.locations||[]).map((r:any)=>({...r,name:r.name,covered_seconds:r.seconds,high_seconds:0,unknown_seconds:0,standby_kwh:0,peak:0})):stats.appliances},cfg);
 const composition=scope.level==='floor'?(stats.locations||[]).map((r:any)=>({...r,name:r.name})):observed;
 const scopeQuery=new URLSearchParams(scope).toString();

 const live=mode==='real'?realLive.devices[0]:null,online=!!live&&now-live.timestamp<60000,liveState=online?'正在接收':live?'数据中断':'未连接设备',rangeDays=Math.round((Date.parse(to)-Date.parse(from))/DAY)+1;
 const forecast=useMemo(()=>forecastPower(mode==='real'&&online?realLive.recent:[],30),[realLive,mode,online]);
 useEffect(()=>{api(authStatusPath()).then(b=>{setAuth(b.authenticated);setAuthStatus(b)}).catch(()=>setError('暂时无法连接网站后端'));const t=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(t)},[]);
 useEffect(()=>{localStorage.setItem('gml-mode',mode)},[mode]);
 useEffect(()=>{if(!message)return;const t=setTimeout(()=>setMessage(''),6500);return()=>clearTimeout(t)},[message]);
 useEffect(()=>{if(!auth)return;Promise.all([api('/config'),api('/appliances')]).then(([c,a])=>{setCfg(c);setDraft(c);setCatalog(a)}).catch(e=>setError(formatApiError(e)))},[auth,tick]);
 const needsAnalytics=['overview','devices','insights','data'].includes(tab);
 const needsLive=['overview','monitor','learning','data'].includes(tab);
 const needsLearning=['monitor','learning'].includes(tab);
 useEffect(()=>{
  if(mode!=='real'||!auth||!needsAnalytics){if(mode!=='real'||!auth)setServer(null);return;}
  let alive=true,inFlight=false;
  const loadAnalytics=async(force=false)=>{
   if(inFlight||(!force&&((typeof document!=='undefined'&&document.hidden)||Date.now()<quotaPausedUntil.current)))return;
   inFlight=true;
   try{const s=await api(`/analytics?from=${from}&to=${to}&${scopeQuery}`);quotaPausedUntil.current=0;if(alive){setServer(s);setError('');}}
   catch(e){if(isQuotaError(e))quotaPausedUntil.current=Date.now()+D1_QUOTA_COOLDOWN_MS;if(alive){setServer(null);setError(formatApiError(e));}}
   finally{inFlight=false;}
  };
  void loadAnalytics(true);
  const timer=setInterval(()=>void loadAnalytics(false),60_000);
  return()=>{alive=false;clearInterval(timer);};
 },[mode,auth,from,to,tick,scopeQuery,needsAnalytics]);
 useEffect(()=>{
  if(mode!=='real'||!auth||!needsLive){if(mode!=='real'||!auth){setRealLive({devices:[],recent:[]});setLearn({captures:[]});}return;}
  let alive=true,inFlight=false,lastFetchedAt=0;
  const loadLive=async(force=false)=>{
   if(inFlight||(!force&&((typeof document!=='undefined'&&document.hidden)||Date.now()<quotaPausedUntil.current)))return;
   inFlight=true;
   try{
    const[l,learning]=await Promise.all([api('/live?'+scopeQuery),needsLearning?api('/learning'):Promise.resolve(null)]);
    lastFetchedAt=Date.now();
    quotaPausedUntil.current=0;
    if(alive){setRealLive(l);if(learning)setLearn(learning);setError('');}
   }catch(e){if(isQuotaError(e))quotaPausedUntil.current=Date.now()+D1_QUOTA_COOLDOWN_MS;if(alive)setError(formatApiError(e));}
   finally{inFlight=false;}
  };
  const onVisible=()=>{
   if(typeof document!=='undefined'&&!document.hidden&&Date.now()-lastFetchedAt>=5_000&&Date.now()>=quotaPausedUntil.current)void loadLive(true);
  };
  void loadLive(true);
  const timer=setInterval(()=>void loadLive(false),learn.job?.status==='capturing'?3_000:20_000);
  if(typeof document!=='undefined')document.addEventListener('visibilitychange',onVisible);
  return()=>{
   alive=false;clearInterval(timer);
   if(typeof document!=='undefined')document.removeEventListener('visibilitychange',onVisible);
  };
 },[mode,auth,tick,scopeQuery,needsLive,needsLearning,learn.job?.status]);
 useEffect(()=>{if(appliances.length&&!appliances.some(a=>a.id===selected))setSelected(appliances.find(a=>a.id!=='unknown')?.id||'')},[appliances,selected]);
 function period(n:string){setPreset(n);setFrom(ago(Number(n)-1));setTo(ago(0))}
 function needAuth(){if(!auth){setLogin(true);return false}if(mode==='demo'){setMessage('请先切换到真实记录，再管理你的设备和数据。');return false}return true}
 async function run(fn:()=>Promise<void>){setBusy(true);try{await fn()}catch(e){setMessage((e as Error).message)}finally{setBusy(false)}}
 async function add(){if(!needAuth())return;await run(async()=>{const a=await api('/appliances','POST',{name,rated_power:Number(rated||0)});setName('');setRated('');setSelected(a.id);setTick(x=>x+1);setMessage('电器已保存。铭牌功率用于筛选，实际功率以采集记录为准。')})}
 async function importCSV(file:File){if(!needAuth())return;await run(async()=>{if(file.size>4000000)throw Error('CSV 最大 4 MB');const rows=csvRows(await file.text()).map((r:any)=>({...r,appliance_id:r.appliance_id||importAppliance||null,state:r.state==='unknown'?importState:r.state,state_source:r.state==='unknown'&&importState!=='unknown'?'manual':r.state_source}));let inserted=0,duplicates=0;for(let j=0;j<rows.length;j+=10000){const result=await api('/import','POST',{readings:rows.slice(j,j+10000)});inserted+=result.inserted;duplicates+=result.duplicates}if(rows.length){const end=Math.max(...rows.map((r:any)=>r.timestamp));setTo(dayKey(end));setFrom(dayKey(Math.max(Math.min(...rows.map((r:any)=>r.timestamp)),end-30*DAY)))}setTick(x=>x+1);setMessage(`已保存 ${inserted} 条记录，忽略 ${duplicates} 条重复记录。导入不会冒充设备在线。`)})}
 async function importLearning(file:File){if(!needAuth())return;await run(async()=>{if(file.size>4000000)throw Error('学习 JSON 最大 4 MB');const result=await api('/learning/import','POST',JSON.parse(await file.text()));setTick(x=>x+1);setMessage(`已导入 ${result.imported} 段实物样本；请重新学习并验证。`)})}
 async function capture(){if(!needAuth())return;await run(async()=>{if(!selected)throw Error('请先在电器页新增电器');await api('/learning/start','POST',{appliance_id:selected,state,device_id:live?.device_id});setTick(x=>x+1);setMessage('开始记录当前真实状态，请保持约 20 秒。云端不控制插座供电。')})}
 async function trainNow(){if(!needAuth())return;await run(async()=>{const profile=learn.profile||learn.captures.find((c:any)=>!c.excluded)?.profile;if(!profile)throw Error('请先采集或导入至少两类样本');const model=await api('/learning/train','POST',{profile});setTick(x=>x+1);setMessage(model.validation.passed?'采集段验证通过，兼容实时数据将启用参考识别。':'本次验证未通过，模型未启用；请核对状态并补采样本。')})}
 function exportData(){if(mode==='demo'){if(demoStats.error){setMessage(demoStats.error);return}download('模式,日期,记录电量kWh,有效设备秒\r\n'+stats.daily.map((d:any)=>['demo-summary',d.date,d.kwh,d.seconds].join(',')).join('\r\n'),'演示汇总-非实测.csv');return}if(!needAuth())return;void run(async()=>{const r=await fetch(`/api/export?from=${from}&to=${to}&${scopeQuery}`);if(!r.ok)throw Error(((await r.json()) as any).error);download(await r.text(),'绿电实验室-真实记录.csv')})}
 const selectedNav=NAV.find(n=>n.id===tab)!;
 const duty=(a:any)=>pct(a.running_seconds,stats.covered_seconds);
 const transition=(id:string)=>{history.replaceState(null,'','#'+id);setTab(id);setShowMenu(false);window.scrollTo({top:0,behavior:'smooth'})};
 const table=<div className="table-scroll"><table><thead><tr><th>电器</th><th>记录用电量</th><th>运行时长</th><th>运行占观测比 <Info size={12}/></th><th>峰值功率</th><th>电量占比</th></tr></thead><tbody>{list.map((a:any,j:number)=><tr key={a.id}><td><span className={'appliance-icon tone-'+j%4}>{a.name.includes('空调')?<Wind size={20}/>:a.name.includes('电脑')?<Monitor size={19}/>:a.name.includes('壶')?<Droplets size={19}/>:<Plug size={19}/>}</span><strong>{a.name}</strong>{Math.max(a.rated_power||0,a.peak)>=cfg.threshold&&<span className="tag amber">大功率</span>}</td><td className="numeric">{fmt(a.kwh)}<small> kWh</small></td><td>{fmt(a.running_seconds/3600,1)}<small> h</small></td><td><span className="rate-number">{fmt(duty(a),1)}%</span><div className="progress-bar"><i style={{width:duty(a)+'%',background:COLORS[j%COLORS.length]}}/></div></td><td>{fmt(a.peak,0)}<small> W</small></td><td><span className="share-dot" style={{background:COLORS[j%COLORS.length]}}/>{fmt(pct(a.kwh,stats.kwh),1)}%</td></tr>)}</tbody></table>{!list.length&&<Empty title={highOnly?'暂无达到阈值的电器':'还没有电器用电记录'} text={highOnly?'调整大功率阈值，或继续记录。':'新增电器、完成标注并上传真实数据后，可在这里对比。'}/>}</div>;
 return <div className="app-shell"><aside className={showMenu?'sidebar open':'sidebar'}><a className="brand" href="/washer" onClick={e=>{if(!isAdminView){e.preventDefault();transition('overview')}}}><span className="brand-mark"><Zap size={25} fill="currentColor"/></span><div>绿电实验室<small>GREEN METER LAB</small></div></a><nav aria-label="主导航"><a className="nav-item" href="/washer"><Activity size={18}/><span>{isAdminView?'返回洗衣机监测':'洗衣机试点'}</span></a>{NAV_GROUPS.map(group=><div className="nav-group" key={group}><p className="nav-label">{group}</p>{visibleNav.filter(n=>n.group===group).map(n=><button className={tab===n.id?'nav-item active':'nav-item'} aria-current={tab===n.id?'page':undefined} key={n.id} onClick={()=>transition(n.id)}><n.icon size={18}/><span>{n.name}</span></button>)}</div>)}</nav><div className="sidebar-bottom"><span className="tiny-dot"/>{mode==='demo'?'正在查看演示':'真实数据空间'}<span className="version">v2.4.0</span></div></aside>{showMenu&&<button className="menu-shade" aria-label="关闭导航" onClick={()=>setShowMenu(false)}/>}
 <div className="workspace"><header className="topbar"><div className="breadcrumb"><button className="menu-toggle" aria-label="展开导航" onClick={()=>setShowMenu(!showMenu)}><Menu size={20}/></button><span>我的实验室</span><ChevronRight size={14}/><strong>{selectedNav.name}</strong></div><div className="top-actions"><button className={'mode-switch '+(mode==='demo'?'demo':'')} onClick={()=>setMode(mode==='demo'?'real':'demo')}><span className="tiny-dot"/>{mode==='demo'?'演示模式':'真实记录'}<ChevronRight size={13}/></button><button className="avatar" title={auth?'退出登录':'管理登录'} aria-label={auth?'退出登录':'管理登录'} onClick={()=>auth?void run(async()=>{await api('/auth/logout','POST');setAuth(false);setServer(null);setCatalog([]);setLearn({captures:[]});setRealLive({devices:[],recent:[]});setMessage('已退出真实数据访问')}):setLogin(true)}>{auth?<LogOut size={17}/>:<LockKeyhole size={17}/>}</button></div></header>
 <main><div className="page-intro"><div><div className="eyebrow">{selectedNav.en}</div><h1>{selectedNav.name}</h1><p>{selectedNav.description}</p></div>{['overview','devices','data'].includes(tab)&&<button className="button export" onClick={exportData}><Download size={16}/>导出记录</button>}</div>
 <div className={'data-notice '+(mode==='demo'?'demo-notice':'')}><div><Info size={16}/><span>{mode==='demo'?<><strong>你正在浏览演示数据</strong> · 以下为模拟的分时用电场景，不是插座实测。</>:<><strong>云端记录</strong> · {auth?'断连时段不补算。':'登录后查看你的记录，未登录不会读取真实数据。'}{auth&&server?.simulated_records>0&&<b> 当前统计含 {server.simulated_records} 条旧版模拟读数。</b>}{auth&&server?.excluded_simulator_records>0&&<b> 已排除 {server.excluded_simulator_records} 条测试读数。</b>}</>}</span></div>{mode==='demo'?<button onClick={()=>setMode('real')}>切换真实记录 <ArrowRight size={14}/></button>:!auth?<button onClick={()=>setLogin(true)}>管理登录 <ArrowRight size={14}/></button>:<span className="secured"><LockKeyhole size={12}/>访问已验证</span>}</div>
 {(error||campus.error||demoStats.error)&&<div className="error-notice"><TriangleAlert size={16}/>{error||campus.error||demoStats.error}<button onClick={()=>setTick(x=>x+1)}>重试</button></div>}
 {['overview','monitor','devices','insights','campus','effects','community'].includes(tab)&&<ScopeBar roster={campus.roster} scope={scope} setScope={setScope} showLevel={['overview','monitor','devices','insights'].includes(tab)}/> }
 {['overview','devices','insights'].includes(tab)&&<div className="filterbar"><div className="segmented">{[['1','今天'],['7','近 7 天'],['30','近 30 天']].map(([n,label])=><button key={n} className={preset===n?'selected':''} onClick={()=>period(n)}>{label}</button>)}</div><div className="date-inputs"><CalendarDays size={15}/><input aria-label="开始日期" type="date" value={from} onChange={e=>{setPreset('custom');setFrom(e.target.value)}}/><span>—</span><input aria-label="结束日期" type="date" value={to} onChange={e=>{setPreset('custom');setTo(e.target.value)}}/></div><span className="period-note">Asia / Shanghai · {Number.isFinite(rangeDays)?rangeDays:'—'} 天</span></div>}
 <div className="new-content">{tab==='campus'&&<CampusManagement data={campus} Panel={Panel} run={run} setMessage={setMessage} busy={busy} mode={mode} auth={auth} askLogin={()=>setLogin(true)}/>} {tab==='effects'&&<Effects data={campus} Panel={Panel} Chart={Chart} run={run} setMessage={setMessage} busy={busy} mode={mode} auth={auth} askLogin={()=>setLogin(true)} download={download} cfg={cfg}/>} {tab==='community'&&<Community data={campus} Panel={Panel} run={run} setMessage={setMessage} busy={busy} mode={mode} auth={auth} askLogin={()=>setLogin(true)} goEffects={()=>transition('effects')}/>}</div>
 {tab==='monitor'&&<>
 <Panel title="设备采集状态" action={<button className="button" onClick={()=>transition('data')}><Settings size={15}/>接入设置</button>}>
 <div className="live-status-row"><span className={'live-state '+(online?'online':'')}><span className="tiny-dot"/>{mode==='demo'?'演示模式':liveState}</span><strong>{mode==='demo'?'示例插座':live?.device_id||'尚无设备记录'}</strong>{live&&<MeterSource source={live.data_source}/>}<span>最后更新：{mode==='demo'?'模拟数据':clock(live?.timestamp)}</span></div>
 <div className="quality-grid"><div><span>当前功率</span><strong>{mode==='demo'?fmt(demo.rows.at(-1)?.power,1):online?fmt(live?.power,1):'—'} <small>W</small></strong></div><div><span>累计电表读数</span><strong>{mode==='real'?fmt(live?.energy,4):'—'} <small>kWh</small></strong></div><div><span>负载状态</span><strong>{mode==='demo'?'模拟场景':stateName(live?.state||'unknown')}</strong></div><div><span>测量质量</span><strong>{mode==='demo'?'演示':live?.data_source==='simulator'?'模拟值':live?.quality==='calibrated'?'已标定':live?'参考估算':'尚无记录'}</strong></div></div>
 <p className="helper">超过 60 秒未收到新记录显示数据中断。没有累计读数时保留空值；参考瓦数不作为已标定计量。</p></Panel>
 <Panel title="最新原始波形" caption="最近一帧 128 对 ADC，电压、电流各自成图；不是已标定的物理单位。">{mode==='real'&&online&&live?.signal?<div className="wave-grid"><div><strong>电压通道 · ADC</strong><Wave values={live.signal.voltagePreviewADC} color="#2c7255"/></div><div><strong>电流通道 · ADC</strong><Wave values={live.signal.currentPreviewADC} color="#c78d52"/></div></div>:<Empty title="等待实时原始波形" text="收到网关上传的原始波形后显示。树莓派当前同步用电摘要。"/>}</Panel>
 <Panel title="学习与识别" caption="设备接通后，可到电器学习页面记录实际状态。"><div className="monitor-learning"><div><strong>{mode==='real'&&learn.model?.validation?.passed?'参考识别已启用':'尚未启用识别模型'}</strong><p>电器名称来自人工标注或通过验证的模型，未知状态保留为未知。</p></div><button className="button" onClick={()=>transition('learning')}>打开电器学习<ArrowRight size={15}/></button></div></Panel>
 </>}
 {tab==='overview'&&<><div className="overview-top"><section className="energy-hero"><div className="hero-copy"><span className="hero-kicker"><Zap size={15}/>所选时段 · 记录用电量</span><div className="energy-total">{stats.covered_seconds?fmt(stats.kwh):'—'}<span>kWh</span></div><p>{stats.covered_seconds?<>相当于约 <strong>¥{fmt(stats.kwh*cfg.tariff)}</strong> 电费 · <strong>{fmt(stats.kwh*cfg.carbon)}</strong> kg CO₂ 估算</>:'接入设备或导入记录后，统计将从这里开始。'}</p><div className="hero-tags"><span><Clock3 size={12}/>{fmt(stats.covered_seconds/3600,1)} 设备小时有效观测</span><span>{stats.reference_kwh>0||mode==='demo'?'含参考功率积分估算':'按上传计量记录统计'}</span></div></div></section><section className="connection-card"><div className="card-overline"><span>实时连接</span>{mode==='demo'?<span className="tag">演示</span>:<span className={'connection-label '+(online?'online':'')}><i/>{liveState}</span>}</div><div className="connection-main"><span className="socket-icon"><Plug size={29}/></span><div><h3>{mode==='demo'?'智能插座 · 示例设备':live?.device_id||'等待第一台插座'}</h3><p>{mode==='demo'?'分时模拟场景':live?.profile?'socket128 · 原始 ADC':'192.168.1.2 : 8266'}</p></div></div><div className="current-power"><span>当前功率{mode==='real'&&live?.quality==='reference'?' · 参考':''}</span><strong>{mode==='demo'?fmt(demo.rows.at(-1)?.power,0):online?fmt(live.power,0):'—'}<small> W</small></strong></div><button className="text-button" onClick={()=>transition('monitor')}>查看实时监测 <ArrowUpRight size={15}/></button></section></div>
 <LocationAnalysis stats={stats} level={scope.level} demo={mode==='demo'} Panel={Panel}/>
 <div className="metric-grid">{[{name:'日均记录用电',value:stats.covered_seconds?fmt(stats.kwh/Math.max(1,stats.daily.filter((d:any)=>d.seconds>0).length)):'—',unit:'kWh',note:'按有记录的日期平均，非完整日比较',icon:ChartNoAxesCombined,tone:''},{name:'单设备峰值功率',value:stats.covered_seconds?fmt(stats.peak,0):'—',unit:'W',note:`大功率阈值 ${cfg.threshold} W`,icon:Flame,tone:'orange'},{name:scope.level==='floor'?'有记录的楼层':'已记录电器',value:scope.level==='floor'?(stats.locations||[]).length:observed.filter((a:any)=>a.id!=='unknown').length,unit:scope.level==='floor'?'层':'台',note:scope.level==='floor'?'按楼层总表与有效归属统计':`${appliances.filter((a:any)=>a.id!=='unknown').length} 台已登记 · 按记录中的标签统计`,icon:Plug,tone:'sage'},{name:'目标节电空间',value:stats.covered_seconds?fmt(stats.kwh*cfg.goal/100):'—',unit:'kWh',note:`减少 ${cfg.goal}% 的目标情景，非实测节省`,icon:Leaf,tone:'lime'}].map(m=><section className="metric" key={m.name}><div><span>{m.name}</span><i className={m.tone}><m.icon size={17}/></i></div><strong>{m.value}<small>{m.unit}</small></strong><p>{m.note}</p></section>)}</div>
 <div className="main-grid"><Panel title="用电趋势" caption="记录电量按自然日统计 · kWh" action={<span className="legend"><i/>记录用电量</span>}><Chart values={stats.daily.map((d:any)=>d.seconds?d.kwh:null)} labels={stats.daily.map((d:any)=>d.date.slice(5).replace('-','/'))} kind="bars"/><div className="panel-foot"><Info size={13}/>{mode==='demo'?'演示数据用于了解功能，不写入真实数据库。':'没有累计电表读数时，仅对连续有效功率片段积分估算。'}</div></Panel><Panel title="用电构成" caption="哪些用电对象值得优先关注" action={<button className="icon-button" aria-label="查看电器" onClick={()=>transition('devices')}><ArrowUpRight size={18}/></button>}>{composition.length?<><div className="donut-wrap"><svg viewBox="0 0 180 180" role="img" aria-label="各电器用电占比"><circle cx="90" cy="90" r="65" fill="none" stroke="#eef1e9" strokeWidth="20"/>{composition.map((a:any,j:number)=>{const amount=pct(a.kwh,stats.kwh),offset=composition.slice(0,j).reduce((s:number,x:any)=>s+pct(x.kwh,stats.kwh),0);return <circle key={a.id} cx="90" cy="90" r="65" pathLength="100" fill="none" stroke={COLORS[j%COLORS.length]} strokeWidth="20" strokeDasharray={`${Math.max(0,amount-.65)} ${100-Math.max(0,amount-.65)}`} strokeDashoffset={-offset} transform="rotate(-90 90 90)"/>})}<text x="90" y="86" textAnchor="middle" className="donut-value">{fmt(stats.kwh,1)}</text><text x="90" y="108" textAnchor="middle" className="donut-label">记录用电 / kWh</text></svg></div><div className="composition-list">{composition.slice(0,5).map((a:any,j:number)=><div key={a.id}><span><i style={{background:COLORS[j]}}/>{a.name}</span><strong>{fmt(pct(a.kwh,stats.kwh),1)}<small>%</small></strong></div>)}</div></>:<Empty title="暂无用电构成" text="带电器标签的记录上传后显示。"/>}</Panel></div>
 <div className="main-grid lower-grid"><Panel title={scope.level==='floor'?'楼层总表分析':'电器运行与用电'} caption={scope.level==='floor'?'总表用于楼层整体对照，电器类型需另外采集':'运行占比的分母为全部有效观测时间'} action={<button className="text-button" onClick={()=>transition('devices')}>全部电器<ChevronRight size={15}/></button>}>{scope.level==='floor'?<p className="helper">楼层总表的耗电不能直接拆分为电器类型。下方按楼层比较已观测电量。</p>:table}</Panel><section className="insight-card"><span className="insight-kicker"><Sparkles size={16}/>本期节能提示</span><h2>{insights[0].title}</h2><p>{insights[0].detail}</p><div className="insight-metric">{insights[0].metric}<span>依据当前筛选记录</span></div><button onClick={()=>transition('insights')}>查看优化建议<ArrowRight size={16}/></button><Leaf className="watermark" size={100}/></section></div></>}
 {['devices','insights'].includes(tab)&&<LocationAnalysis stats={stats} level={scope.level} demo={mode==='demo'} Panel={Panel}/>}
 {tab==='devices'&&scope.level==='floor'&&<div className="campus-note"><Info size={15}/>当前查看楼层总表。电器类型和大功率电器使用率需要切换为“电器插座”后查看。</div>}
 {tab==='devices'&&scope.level==='appliance'&&<><div className="section-summary"><span><Plug size={20}/><strong>{observed.filter((a:any)=>a.id!=='unknown').length}</strong> 台电器有记录</span><span><Flame size={19}/><strong>{observed.filter((a:any)=>Math.max(a.rated_power||0,a.peak)>=cfg.threshold).length}</strong> 台达到大功率阈值</span><span><Clock3 size={19}/><strong>{fmt(stats.covered_seconds/3600,1)}</strong> 设备小时有效观测</span></div><Panel title="电器用电对比" caption="运行占观测比 = 该电器运行时长 ÷ 全部有效观测时长；未识别状态不计入运行时长。" action={<label className="check-filter"><input type="checkbox" checked={highOnly} onChange={e=>setHighOnly(e.target.checked)}/>只看大功率电器</label>}>{table}</Panel><div className="two-columns"><Panel title="大功率启用时段" caption={`按超过 ${cfg.threshold} W 的记录，比较占全部观测时间的比例`}>{observed.filter((a:any)=>Math.max(a.rated_power||0,a.peak)>=cfg.threshold).sort((a:any,b:any)=>b.high_seconds-a.high_seconds).map((a:any,j:number)=><div className="rank-row" key={a.id}><span className="rank">0{j+1}</span><div><strong>{a.name}</strong><div className="rank-track"><i style={{width:pct(a.high_seconds,stats.covered_seconds)+'%'}}/></div></div><span>{fmt(pct(a.high_seconds,stats.covered_seconds),1)}%<small>{fmt(a.high_seconds/3600,1)} 小时</small></span></div>)}{!observed.length&&<Empty title="等待有效记录"/>}</Panel><Panel title="新增实验电器" caption="填写铭牌功率，便于筛选与核对。它不会替代实际测量。"><div className="form-body"><label>电器名称<input placeholder="例如：吹风机" value={name} maxLength={32} onChange={e=>setName(e.target.value)}/></label><label>铭牌最大功率 / W<input type="number" placeholder="例如：1600" value={rated} onChange={e=>setRated(e.target.value)} min="0" max="100000"/></label><button className="button primary" disabled={busy} onClick={add}><Plus size={16}/>保存电器</button><p className="helper">{mode==='demo'?'演示电器不会写入你的真实目录，请切换真实记录后新增。':catalog.length?`已登记：${catalog.map(a=>a.name).join('、')}`:'真实电器目录目前为空。'}</p>{mode==='real'&&catalog.map(a=><div className="catalog-entry" key={a.id}><span>{a.name}</span><button className="text-button" onClick={()=>void run(async()=>{await navigator.clipboard.writeText(a.id);setMessage('已复制电器编号，可用于采集程序人工标注。')})}><Copy size={12}/>复制编号</button></div>)}</div></Panel></div></>}
 {tab==='insights'&&<><div className="insight-banner"><div><span className="eyebrow">LESS WASTE, MORE POSSIBILITY</span><h2>先找到重点，再验证改变。</h2><p>建议由当前记录生成，电费与碳排为估算；不把缺失数据当作节电。</p></div><div className="goal-orb"><Leaf size={25}/><strong>{cfg.goal}%</strong><span>本期目标情景</span></div></div><div className="recommendations">{insights.map((x:any,j:number)=><section className="recommendation" key={x.type}><span className="recommend-number">0{j+1}</span><div><span className={'tag '+(x.type==='high'?'amber':'')}>{x.type==='focus'?'优先关注':x.type==='high'?'使用习惯':x.type==='standby'?'闲置耗电':x.type==='quality'?'数据质量':'改善目标'}</span><h2>{x.title}</h2><p>{x.detail}</p><strong>{x.metric}</strong></div><ArrowUpRight size={21}/></section>)}</div><Panel title="功率峰谷 · 下一步观察" caption="历史峰值与短时趋势分开展示"><div className="forecast-summary"><div><span>已记录功率峰值</span><strong>{stats.covered_seconds?fmt(stats.peak,0):'—'}<small> W</small></strong></div><div><span>未来 30 秒 · 预测峰值</span><strong>{'error'in forecast?'—':fmt(forecast.peak.power_w,0)}<small> W</small></strong></div><div><span>未来 30 秒 · 预测谷值</span><strong>{'error'in forecast?'—':fmt(forecast.valley.power_w,0)}<small> W</small></strong></div></div>{'error'in forecast?<Empty title="短时预测等待连续功率摘要" text={mode==='demo'?'预测只在真实模式下使用至少连续 90 秒的每秒记录；不会把演示电量转换为真实预测。':forecast.error}/>:<><Chart values={forecast.future.map((r:any)=>r.power_w)} labels={forecast.future.map((r:any)=>'+'+r.seconds+'s')} color="#c78d52" unit="W" future/><p className="helper">{forecast.model} · 最近 20 秒滚动检验 MAE {fmt(forecast.mae,1)} W。短时外推，不能预知人为开关机。{forecast.flat?'当前趋势较平稳，不强行标记峰谷。':''}</p></>}</Panel></>}
 {tab==='learning'&&<><div className="learning-steps">{['登记电器','分状态采样','学习并验证','实时参考识别'].map((s,j)=><div key={s}><span>0{j+1}</span><strong>{s}</strong>{j<3&&<ChevronRight size={16}/>}</div>)}</div><div className="two-columns"><Panel title="采集一个真实状态" caption="每类至少 3 个独立段，每段约 20 秒"><div className="form-body"><div className="form-pair"><label>这次学习哪台电器<select value={selected} onChange={e=>setSelected(e.target.value)}>{!appliances.length&&<option value="">请先新增电器</option>}{appliances.filter((a:any)=>a.id!=='unknown').map((a:any)=><option value={a.id} key={a.id}>{a.name}</option>)}</select></label><label>现在的实际状态<select value={state} onChange={e=>setState(e.target.value)}><option value="running">运行</option><option value="off">关闭</option><option value="standby">待机</option></select></label></div><div className="capture-ready"><span className={'tiny-dot '+(online?'green':'')}/><div><strong>{mode==='demo'?'演示模式不采集真实样本':online?'实时摘要已接入':'尚未收到实时数据'}</strong><p>先选择名称与实际状态，接收新的原始波形后才能保存学习段。云端不会切换供电。</p></div></div>{learn.job?.status==='capturing'&&<><progress max={20.5} value={Math.min(20.5,(now-learn.job.started_at)/1000)}/><p className="helper">{now<learn.job.ends_at?`正在记录 · 已过 ${fmt((now-learn.job.started_at)/1000,0)} 秒`:'采集时间已到，等待最后一批数据归档（最多 12 秒）'}</p></>}<div className="button-row"><button className="button primary" onClick={capture} disabled={busy||learn.job?.status==='capturing'}><Activity size={16}/>采集这一状态 · 20 秒</button>{learn.job?.status==='capturing'&&<button className="button" onClick={()=>void run(async()=>{await api('/learning/cancel','POST');setTick(x=>x+1)})}>取消本段</button>}<button className="button" onClick={()=>transition('devices')}><Plus size={15}/>新增电器</button></div>{learn.job?.status==='incomplete'&&<p className="error-text">上一段存在断连、缺帧或不完整窗口，没有保存为训练样本。请保持设备状态并重试。</p>}</div></Panel><Panel title="学习与验证" caption="按完整采集段验证，满足条件后启用"><div className="model-result"><span className="tag">{learn.model?.validation?.passed?'模型已通过采集段验证':'尚未启用模型'}</span><h3>{online&&live?.match?.key?`${live.match.appliance||'不判断电器名称'} · ${live.match.state}`:online&&learn.model?'未知 / 等待稳定匹配':'从你的样本开始'}</h3><p>{learn.model?`留出验证平衡准确率 ${fmt(learn.model.validation.balancedAccuracy*100,1)}% · ${learn.model.validation.folds} 折；不代表未知电器准确率。`:'先采一台电器的关闭与运行状态，各 3 段，再进行学习。相似或没见过的波形会显示未知。'}</p><div className="button-row"><button className="button primary" onClick={trainNow} disabled={busy}><Sparkles size={16}/>学习并验证</button><label className="button file-button"><Upload size={15}/>导入学习样本 JSON<input type="file" accept=".json" onChange={e=>{if(e.target.files?.[0])void importLearning(e.target.files[0]);e.target.value=''}}/></label></div></div></Panel></div><Panel title="独立学习段" caption="错误标签可停用或恢复，修改后需要重新学习" action={<button className="text-button" onClick={()=>{if(needAuth())void run(async()=>download(JSON.stringify(await api('/learning/export'),null,2),'电器学习样本.json','application/json'))}}><Download size={15}/>导出样本</button>}>{mode==='real'&&learn.captures.length?<div className="table-scroll"><table><thead><tr><th>电器</th><th>实际状态</th><th>采集时间</th><th>有效窗口</th><th>复核</th></tr></thead><tbody>{learn.captures.map((c:any)=><tr key={c.id}><td><strong>{c.label.applianceName}</strong></td><td>{stateName(c.label.state)}</td><td>{clock(c.endedAt)}</td><td>{c.windows.length}</td><td><button className="text-button" onClick={()=>void run(async()=>{await api('/learning/review','POST',{id:c.id,excluded:!c.excluded});setTick(x=>x+1)})}>{c.excluded?'恢复本段':'停用本段'}</button></td></tr>)}</tbody></table></div>:<Empty title="还没有你的真实学习样本" text="离线演示、历史功率 CSV 和回环测试不作为实时学习样本。可导入已导出的实物学习样本。"/>}</Panel><p className="method-note"><Info size={15}/>单插座内对已学习范围进行匹配，不分解同时使用的混合负载。6400 Hz 是配置值；物理瓦数仍需实物标定。</p></>}
 {tab==='data'&&<>
 <ol className="gateway-flow" aria-label="数据传输路径">
   <li><Plug size={22}/><strong>智能插座</strong><small>测量用电</small></li>
   <li><Cpu size={22}/><strong>树莓派网关</strong><small>读取并上传</small></li>
   <li><Cloud size={22}/><strong>Cloudflare</strong><small>后端接收并保存</small></li>
   <li><Monitor size={22}/><strong>绿电实验室</strong><small>从后端读取并展示</small></li>
 </ol>
 <div className="two-columns">
   <Panel title="设备、运行电表与采集密钥统一管理" caption="查看所有运行电表、已登记设备、看板绑定与上传密钥">
     <GatewaySetup key={auth&&mode==='real'?'authorized':'preview'} enabled={auth&&mode==='real'}
       openSetup={()=>auth?setMode('real'):setLogin(true)} busy={busy} run={run} notify={setMessage} onRefresh={()=>setTick(x=>x+1)}/>
   </Panel>
   <Panel title="导入历史记录" caption="支持计量读数，也支持明确标记的参考瓦数"><div className="form-body"><div className="form-pair"><label>无标签记录归属<select value={importAppliance} onChange={e=>setImportAppliance(e.target.value)}><option value="">不指定 / 未标记</option>{appliances.filter((a:any)=>a.id!=='unknown').map((a:any)=><option value={a.id} key={a.id}>{a.name}</option>)}</select></label><label>无状态记录标注<select value={importState} onChange={e=>setImportState(e.target.value)}><option value="unknown">未知</option><option value="running">运行</option><option value="off">关闭</option><option value="standby">待机</option></select></label></div><label className="upload-zone"><Upload size={26}/><strong>选择功率记录 CSV</strong><span>最大 4 MB · 时间需含时区 · 重复记录自动忽略</span><input type="file" accept=".csv" onChange={e=>{if(e.target.files?.[0])void importCSV(e.target.files[0]);e.target.value=''}}/></label><button className="text-button" onClick={()=>download('device_id,timestamp,session_id,power_w,estimated_power_w,energy_kwh,quality,appliance_id,state,state_source\r\n','用电记录模板.csv')}><Download size={15}/>下载空白模板</button><p className="helper">未标定数据填写 estimated_power_w，quality 填 reference，energy_kwh 留空；不能将参考功率当作累计计量电量。</p></div></Panel>
 </div>
 <Panel title="数据完整性" caption="缺失时段单独保留，不把中断当作省电"><div className="quality-grid"><div><span>当前设备连接</span><strong>{mode==='demo'?'演示':liveState}</strong></div><div><span>范围内记录</span><strong>{fmt(stats.records,0)}<small> 条</small></strong></div><div><span>中断 / 会话变化</span><strong>{fmt(stats.gaps,0)}<small> 次</small></strong></div><div><span>累计电表重置</span><strong>{fmt(stats.resets,0)}<small> 次</small></strong></div></div><p className="helper">最近实测摘要：{clock(live?.timestamp)}。超过 60 秒未收到新设备记录显示数据中断；CSV 导入不改变在线状态。</p></Panel>
 </>}

 {tab==='settings'&&<div className="settings-layout"><Panel title="统计与分析参数" caption="参数影响估算与筛选，不改变已保存的原始记录"><div className="form-body settings-form">{[{id:'tariff',label:'电价',unit:'元 / kWh',hint:'用于估算电费，不含阶梯或分时计费。',max:100},{id:'carbon',label:'碳排放系数',unit:'kg CO₂ / kWh',hint:'0.785 为原计划默认值，碳排结果均为估算。',max:10},{id:'threshold',label:'大功率阈值',unit:'W',hint:'以实际功率或铭牌最大功率达到阈值的电器纳入筛选。',max:100000},{id:'goal',label:'节电目标情景',unit:'%',hint:'只用于目标测算，未验证前不显示为已实现节电。',max:90}].map(f=><label className="setting-row" key={f.id}><div><strong>{f.label}</strong><p>{f.hint}</p></div><span className="input-unit"><input aria-label={f.label} type="number" min="0" max={f.max} step="any" value={draft[f.id]} onChange={e=>setDraft({...draft,[f.id]:Number(e.target.value)})}/><small>{f.unit}</small></span></label>)}<button className="button primary" disabled={busy} onClick={()=>void run(async()=>{if(mode==='demo'){setCfg(draft);setMessage('已应用到演示分析，真实配置未修改。');return}if(!needAuth())return;const c=await api('/config','PUT',draft);setCfg(c);setMessage('统计配置已保存到 Cloudflare D1。')})}><Check size={16}/>{mode==='demo'?'应用演示设置':'保存设置'}</button></div></Panel><section className="settings-note"><Leaf size={30}/><h2>计算口径</h2><p>真实数据保存在你自己的 Cloudflare D1 数据库。管理员登录与采集密钥分别控制查看和上传，演示记录不写入数据库。</p><p>电量优先取连续累计读数差值；没有有效读数时，对连续功率片段积分并标为估算。超过一分钟的缺失不补算。</p><span className="tag">时区 · Asia / Shanghai</span></section></div>}
 <footer><span><span className="tiny-dot"/>GREEN METER LAB</span><span>SDG 7 & 13 <i/> v2.3.0</span></footer></main></div>
 {message&&<div className="toast" role="status"><Info size={18}/><span>{message}</span><button aria-label="关闭提示" onClick={()=>setMessage('')}><X size={16}/></button></div>}
 {login&&<div className="modal-backdrop" onClick={()=>setLogin(false)}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" onClick={e=>e.stopPropagation()}><button className="modal-close" aria-label="关闭" onClick={()=>setLogin(false)}><X size={20}/></button><span className="modal-icon"><LockKeyhole size={25}/></span><h2 id="modal-title">进入真实数据空间</h2><p>真实记录与管理操作需要登录。</p><AdminSignIn api={api} status={authStatus} layout="modal" onSuccess={()=>{setAuth(true);setLogin(false);setMode('real');setTick(x=>x+1)}}/></section></div>}
 </div>
}
const isPilot = /^\/washer\/?$/.test(location.pathname) && !isAdminView;
createRoot(document.getElementById('root')!).render(isPilot ? <Pilot api={api}/> : <App/>);
