import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Activity, ArrowDownToLine, ArrowRight, Clock3, Cloud, LockKeyhole, Menu, Plug, WashingMachine, Zap } from 'lucide-react';
import { dayKey, ZONE } from '../lib/energy-v2.mjs';
import AdminSignIn, { authStatusPath, type AuthStatus } from './admin-sign-in';
import PilotSidebar, { pilotSection, type PilotSection } from './pilot-nav';
import './pilot.css';

type Request = (path: string, method?: string, data?: unknown) => Promise<any>;
type Point = { first: number; last: number; power: number; quality: string; segment: number };
type ChartData = { points: Point[]; truncated: boolean };
type Energy = { kwh: number | null; covered_seconds: number; missing_seconds: number; reference: boolean; estimated: boolean };
type Binding = { name: string; device_id: string };
type Cycle = {
  id: string; started_at: number; ended_at: number | null; source: string; outcome: string; program: string | null;
};
type Detail = Cycle & { energy: Energy; chart: ChartData; marks: {timestamp: number; phase: string}[] };
type Report = {
  binding: Binding | null; date: string; now: number;
  live?: {timestamp: number; power: number; quality: string; session_id: string} | null;
  stats?: Energy; chart?: ChartData; cycle?: Detail | null; list?: Cycle[];
  collecting?: boolean; gateway_online?: boolean | null; state?: string; state_at?: number | null; relay?: string;
  last_cycle_update?: string | null;
  last_cloud_reading_at?: number | null;
  diagnostic?: { reported_at: number; collected_at: number | null; uploaded_at: number | null; pending: number; mode: string; connection: string } | null;
};
const programs: Record<string,string> = { quick:'快洗', standard:'标准', other:'其他' };
const phases: Record<string,string> = { wash:'洗涤', rinse:'漂洗', spin:'脱水', other:'其他' };
const operation: Record<string,string> = { off:'关闭', standby:'待机', running:'运行中', unknown:'未知' };
const outcome: Record<string,string> = { active:'进行中', suspected_finished:'疑似结束', interrupted:'采集已中断', complete:'已结束' };
const number = (value: number | null | undefined, digits=2) => value == null ? '—' : value.toLocaleString('zh-CN',{maximumFractionDigits:digits});
const time = (value: number | null | undefined) => value == null ? '暂无' : new Date(value).toLocaleTimeString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit'});
const stamp = (value: number | null | undefined) => value == null ? '暂无' : new Date(value).toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'});
const localInput = (value: number) => new Date(value + ZONE).toISOString().slice(0,19);
const fromInput = (value: string) => Date.parse(value + '+08:00');
const runtime = (value: number) => value < 60 ? `${Math.round(value)} 秒` : value < 3600 ? `${Math.round(value/60)} 分钟` : `${number(value/3600,1)} 小时`;
const precision = (energy?: Energy) => energy?.reference ? '含参考数据' : energy?.estimated ? '按有功功率估算' : '累计电量读数差';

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

function PowerChart({chart, start, end, marks=[]}: {chart?:ChartData;start:number;end:number;marks?:Detail['marks']}) {
  if (!chart?.points.length) return <div className="pilot-empty"><Activity size={25}/><span>该时段暂无功率记录</span></div>;
  const points = chart.points;
  const max = Math.max(10, Math.ceil(Math.max(...points.map(p=>p.power))/50)*50);
  const left=55, right=733, top=28, bottom=198;
  const x=(t:number)=>left+Math.max(0,Math.min(1,(t-start)/Math.max(1,end-start)))*(right-left);
  const y=(p:number)=>bottom-p/max*(bottom-top);
  return <>
    <svg className="pilot-chart" role="img" aria-label="有功功率曲线，缺失时段断开" viewBox="0 0 756 230">
      {[0,0.25,0.5,0.75,1].map(scale=><g key={scale}>
        <line x1={left} x2={right} y1={y(scale*max)} y2={y(scale*max)} stroke="#dce6dd"/>
        <text x={left-10} y={y(scale*max)+4} textAnchor="end">{number(scale*max,0)}</text>
      </g>)}
      <text x={left} y={16}>W</text>
      {points.map((p,i)=>{
        const previous = points[i-1];
        const color = p.quality==='reference' ? '#9c611d' : '#267258';
        const x1=x(p.first), x2=x(p.last);
        return <g key={`${p.first}-${p.segment}`}>
          {previous?.segment===p.segment&&<line x1={x(previous.last)} y1={y(previous.power)} x2={x1} y2={y(p.power)} stroke={color} strokeWidth="2"/>}
          {x2-x1<1 ? <circle cx={x1} cy={y(p.power)} r="2" fill={color}/> : <line x1={x1} y1={y(p.power)} x2={x2} y2={y(p.power)} stroke={color} strokeWidth="2"/>}
          <title>{stamp(p.first)} · {number(p.power,1)} W{p.quality==='reference'?' · 参考':''}</title>
        </g>;
      })}
      {marks.map(mark=><line key={mark.timestamp} x1={x(mark.timestamp)} x2={x(mark.timestamp)} y1={top} y2={bottom} stroke="#b27333" strokeDasharray="4 5"><title>{phases[mark.phase]} · {time(mark.timestamp)}</title></line>)}
      {[0,0.25,0.5,0.75,1].map((part,i)=><text key={part} x={x(start+part*(end-start))} y={224} textAnchor={i===0?'start':i===4?'end':'middle'}>{time(start+part*(end-start))}</text>)}
    </svg>
    <p className="pilot-hint">绿线为有效功率，橙线为参考功率。缺失时段以断线呈现。{chart.truncated&&'此时段图表仅显示前 1,600 个点。'}</p>
  </>;
}

function BindingForm({binding, save}: {binding: Binding | null;save: (data:Binding)=>void}) {
  const [device,setDevice]=useState(binding?.device_id ?? '');
  const [name,setName]=useState(binding?.name ?? '洗衣机 01');
  return <form className="pilot-form" onSubmit={e=>{e.preventDefault();save({device_id:device.trim(),name:name.trim()});}}>
    <label>插座设备编号<input required value={device} onChange={e=>setDevice(e.target.value)} pattern="[A-Za-z0-9][A-Za-z0-9_\x2d]{0,63}" placeholder="washer-01"/></label>
    <label>显示名称<input required value={name} onChange={e=>setName(e.target.value)} maxLength={32}/></label>
    <button className="pilot-button pilot-primary">保存绑定</button>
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

function CycleLabels({cycle,save}: {cycle:Detail;save:(data:object)=>void}) {
  const [program,setProgram]=useState(cycle.program ?? '');
  function phase(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values=new FormData(e.currentTarget);
    save({action:'phase',cycle_id:cycle.id,timestamp:fromInput(String(values.get('time'))),phase:values.get('phase')});
  }
  return <div className="pilot-labels">
    <form className="pilot-form" onSubmit={e=>{e.preventDefault();save({action:'program',cycle_id:cycle.id,program:program||null});}}>
      <label>所选程序<select value={program} onChange={e=>setProgram(e.target.value)}><option value="">未知</option>{Object.entries(programs).map(([key,label])=><option value={key} key={key}>{label}</option>)}</select></label>
      <button className="pilot-button">保存程序</button>
    </form>
    <form className="pilot-form" onSubmit={phase}>
      <label>阶段开始（UTC+8）<input name="time" type="datetime-local" min={localInput(cycle.started_at)} max={cycle.ended_at?localInput(cycle.ended_at):undefined} step="1" required/></label>
      <label>阶段<select name="phase">{Object.entries(phases).map(([key,label])=><option value={key} key={key}>{label}</option>)}</select></label>
      <button className="pilot-button">保存阶段</button>
    </form>
    {cycle.marks.length>0&&<ul className="pilot-marks">{cycle.marks.map(mark=><li key={mark.timestamp}>
      <span>{time(mark.timestamp)} {phases[mark.phase]}</span><button className="pilot-button" onClick={()=>save({action:'phase',cycle_id:cycle.id,timestamp:mark.timestamp,phase:null})}>移除</button>
    </li>)}</ul>}
  </div>;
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
  const [tick,setTick]=useState(0);
  const [busy,setBusy]=useState(false);
  const sample=mode==='demo';
  const manage=section==='management'&&auth&&!sample;
  const needsLogin=!auth&&!sample&&(login||section==='management');

  useEffect(()=>{
    const readSection=()=>setSection(pilotSection());
    window.addEventListener('popstate',readSection);
    window.addEventListener('hashchange',readSection);
    return ()=>{
      window.removeEventListener('popstate',readSection);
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
  },[section,manage,needsLogin]);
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
    if(!auth||mode==='demo')return;
    let alive=true, inFlight=false, refreshChartAt=0;
    let lastCycleUpdate: string | null | undefined;
    const query=new URLSearchParams({date,...(cycleId?{cycle:cycleId}:{})});
    async function load() {
      if(inFlight)return;
      inFlight=true;
      try {
        let full=Date.now()>=refreshChartAt;
        let response: Report=await api('/pilot?'+query+(full?'':'&live=1'));
        if(!full && response.last_cycle_update!==lastCycleUpdate){
          full=true;
          response=await api('/pilot?'+query);
        }
        if(full)refreshChartAt=Date.now()+300_000;
        lastCycleUpdate=response.last_cycle_update;
        if(alive){
          setData(prior=>full||!prior||prior.binding?.device_id!==response.binding?.device_id ? response : {...prior,...response});
          setError('');
        }
      } catch(e) {
        refreshChartAt=0;
        if(alive){setData(null);setError((e as Error).message);}
      } finally {inFlight=false;}
    }
    void load();
    const interval=setInterval(load,10_000);
    return ()=>{alive=false;clearInterval(interval);};
  },[api,auth,mode,date,cycleId,tick]);

  async function action(fn:()=>Promise<void>) {
    if(busy)return;
    setBusy(true);setMessage('');setError('');
    try { await fn(); } catch(e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  const report=sample?demo(date):auth?data:null;
  const binding=report?.binding;
  const stats=report?.date===date?report?.stats:undefined;
  const cycle=report?.cycle;
  const diagnostic=report?.diagnostic;
  const sameDay=report?.date===date;
  const chartStart=Date.parse(date+'T00:00:00+08:00');
  const current=report?.state ?? 'unknown';
  const cloud=report?.gateway_online==null?'未知':report.gateway_online?'在线':'离线';
  const relay=report?.relay==='on'?'供电中':report?.relay==='off'?'已断电':'未知';
  const collected=diagnostic?.collected_at??report?.live?.timestamp;
  const uploaded=diagnostic?.uploaded_at??report?.last_cloud_reading_at;
  const connected = report?.collecting ? '读数正常' : collected ? '读数中断' : '等待读数';
  const currentPhase=report?.state==='running'&&cycle?.outcome==='active'?cycle.marks.at(-1):null;
  const sidebarStatus=sample?'正在查看演示':report?.gateway_online==null?'树莓派状态未知':'树莓派'+cloud;

  function navigate(next:PilotSection) {
    setMobileOpen(false);
    setMessage('');
    setLogin(false);
    if(next==='management'&&sample)setMode('real');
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
    setMode(value);setLogin(false);setCycleId('');setError('');setMessage('');
    if(section==='management')navigate('overview');
  }

  return <div className={`pilot-shell${compact?' pilot-shell-compact':''}`}>
    <PilotSidebar active={section} compact={compact} mobileOpen={mobileOpen} summary={sidebarStatus}
      gatewayOnline={sample?null:report?.gateway_online??null} toggleCompact={()=>setCompact(value=>!value)}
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
        {!auth&&!sample&&section!=='management'&&<button className="pilot-button" onClick={()=>setLogin(!login)}><LockKeyhole size={15}/>登录</button>}
      </div>
    </div></header>
    <main className="pilot-container pilot-main" aria-busy={loading}>
      {sample&&<p className="pilot-banner">演示模式 · 以下为示例数据</p>}
      {error&&<p className="pilot-banner pilot-error" role="alert">{error}</p>}
      {message&&<p className="pilot-banner" role="status">{message}</p>}
      {needsLogin&&<section id={section==='management'?'management':undefined} tabIndex={-1} className="pilot-panel pilot-anchor">
        <h2><LockKeyhole size={17}/> 管理登录</h2>
        <AdminSignIn api={api} status={authStatus} layout="pilot" onSuccess={()=>{setAuth(true);setLogin(false);}}/>
      </section>}
      <div className="pilot-page-title pilot-anchor" id={manage?'management':'overview'} tabIndex={-1}><div><h1>{manage?'监测管理':'洗衣机监测'}</h1><p>{binding?`${binding.name} · ${binding.device_id}`:'首台洗衣机用电试点'}</p></div></div>
      {manage ? <>
        <section className="pilot-panel">
          <h2>洗衣机绑定</h2>
          <p className="pilot-hint">使用树莓派配置里的插座设备编号。</p>
          <BindingForm key={binding?.device_id ?? 'new'} binding={binding??null} save={value=>void action(async()=>{
            await api('/pilot/binding','PUT',value);setCycleId('');setTick(x=>x+1);setMessage('洗衣机已绑定');
          })}/>
        </section>
        <section className="pilot-panel">
          <h2><Cloud size={19}/> 上传诊断</h2>
          <dl className="pilot-metrics">
            <div><dt>树莓派</dt><dd>{cloud}</dd></div>
            <div><dt>最后采集</dt><dd>{stamp(collected)}</dd></div>
            <div><dt>最后成功上传</dt><dd>{stamp(uploaded)}</dd></div>
            <div><dt>待补传读数</dt><dd>{diagnostic?number(diagnostic.pending,0)+' 条':'未上报'}{diagnostic&&!report?.gateway_online&&<small>上次报告</small>}</dd></div>
            <div><dt>最后网关报告</dt><dd>{stamp(diagnostic?.reported_at)}</dd></div>
          </dl>
          <p className="pilot-hint">{connected}。{diagnostic?.mode==='pi-hotspot'?'方案 1 · 树莓派开热点':diagnostic?.mode==='socket-wifi'?'方案 2 · 树莓派连接插座热点':'联网方案未上报'}。</p>
        </section>
        {binding&&<section className="pilot-panel"><h2>补记洗程</h2><p className="pilot-hint">按现场记录填写开始和结束时间。保存后可为洗程标注程序和阶段。</p><ManualCycle save={saveCycle}/></section>}
      </> : <>
        <section className="pilot-hero" aria-label="运行与用电概览">
          <div className="pilot-hero-state"><span className="pilot-overline"><WashingMachine size={17}/> 当前运行状态</span>
            <strong><i className={current==='running'?'pilot-active':''}/>{operation[current]}</strong>
            <p>{report?.state_at?`${sample?'示例':'规则判断'} · ${stamp(report.state_at)} 更新`:'等待有效状态上报'}</p>
            {currentPhase&&<p>最近标注阶段 · {phases[currentPhase.phase]}</p>}
          </div>
          <div className="pilot-hero-energy"><span className="pilot-overline"><Zap size={17}/> {date===today?'今日用电':'当日用电'}</span>
            <strong>{number(stats?.kwh,3)} <small>kWh</small></strong>
            <p>{stats?.kwh!=null?precision(stats):'暂无可统计区间'}</p>
          </div>
          <div className="pilot-hero-live"><span>树莓派 <b>{cloud}</b></span><span>插座供电 <b>{relay}</b></span><span>有功功率 <b>{report?.collecting?number(report.live?.power,1)+' W':'—'}{report?.collecting&&report.live?.quality==='reference'?'（参考）':''}</b></span></div>
        </section>
        {!auth&&!sample&&!loading&&!needsLogin&&<div className="pilot-panel pilot-access"><div><h2>查看真实记录</h2><p className="pilot-hint">登录后查看洗衣机数据，或先打开演示。</p></div><button className="pilot-button pilot-primary" onClick={()=>setLogin(true)}>登录查看 <ArrowRight size={16}/></button></div>}
        {auth&&!sample&&report&&!binding&&<div className="pilot-panel pilot-access"><div><h2>还未绑定洗衣机</h2><p className="pilot-hint">绑定插座设备编号后即可查看该设备的用电记录。</p></div><button className="pilot-button pilot-primary" onClick={()=>navigate('management')}>去绑定 <ArrowRight size={16}/></button></div>}
        <section className="pilot-panel pilot-anchor" id="usage" tabIndex={-1}>
          <div className="pilot-panel-head">
            <div><h2><Activity size={19}/> 用电统计</h2><p className="pilot-hint">有功功率曲线</p></div>
            <label className="pilot-date">用电日期<input aria-label="用电日期" type="date" required max={today} value={date} onChange={e=>{if(e.target.value)setDate(e.target.value);}}/></label>
          </div>
          {stats&&<div className="pilot-panel-head pilot-usage-meta">
            <p className="pilot-hint">{date===today?'今日':'当日'}记录用电 <strong>{number(stats.kwh,3)} kWh</strong></p>
            <div className="pilot-actions">
            {stats&&<span className="pilot-badge">{stats.missing_seconds>0?`缺失 ${runtime(stats.missing_seconds)}`:'记录完整'}</span>}
            {auth&&!sample&&binding&&<button className="pilot-button" onClick={()=>setTick(x=>x+1)}>更新曲线</button>}
            </div></div>}
          <PowerChart chart={sameDay?report?.chart:undefined} start={chartStart} end={chartStart+86_400_000}/>
          {stats&&<p className="pilot-hint">有效记录覆盖 {runtime(stats.covered_seconds)} · 最近采集 {stamp(collected)}</p>}
        </section>
      </>}
      {(binding||!manage)&&<section className="pilot-panel pilot-anchor" id="cycles" tabIndex={-1}>
        <div className="pilot-panel-head"><h2><Clock3 size={19}/> 洗程记录</h2>{!!report?.list?.length&&<select aria-label="选择洗程"
          value={cycleId||cycle?.id||''} onChange={e=>setCycleId(e.target.value)}>
          {report.list.map(c=><option key={c.id} value={c.id}>{stamp(c.started_at)} · {outcome[c.outcome]}</option>)}
          {cycle&&!report.list.some(c=>c.id===cycle.id)&&<option value={cycle.id}>{stamp(cycle.started_at)}</option>}
        </select>}</div>
        {cycle?<>
          <dl className="pilot-metrics">
            <div><dt>开始</dt><dd>{stamp(cycle.started_at)}</dd></div>
            <div><dt>结束</dt><dd>{cycle.ended_at?stamp(cycle.ended_at):'未知'}</dd></div>
            <div><dt>洗程状态</dt><dd>{outcome[cycle.outcome]}<small>{cycle.source==='manual'?'人工记录':'规则推断'}</small></dd></div>
            <div><dt>记录用电</dt><dd>{number(cycle.energy.kwh,3)} kWh<small>{cycle.energy.kwh!=null?precision(cycle.energy):'暂无可统计区间'}</small></dd></div>
            <div><dt>所选程序</dt><dd>{cycle.program?programs[cycle.program]:'未知'}{cycle.program&&<small>人工标注</small>}</dd></div>
          </dl>
          <PowerChart chart={cycle.chart} start={cycle.started_at} end={Math.min(cycle.ended_at??report!.now,cycle.started_at+86_400_000)} marks={cycle.marks}/>
          <p className="pilot-hint">缺失 {runtime(cycle.energy.missing_seconds)} · 阶段 {cycle.marks.length?cycle.marks.map(m=>`${time(m.timestamp)} ${phases[m.phase]}`).join(' / ')+'（人工标注）':'未知'}</p>
          {manage&&<CycleLabels key={cycle.id+':'+cycle.program} cycle={cycle} save={saveCycle}/>}
        </>:<p className="pilot-hint">暂无完整洗程。可在管理区按实际开始和结束时间补记。</p>}
      </section>}
      {manage&&<section className="pilot-panel pilot-admin-links">
        <h2>接入与样本</h2>
        <a className="pilot-button" href="/?admin=1#data"><Plug size={16}/>树莓派接入与 CSV</a>
        <a className="pilot-button" href="/?admin=1#learning"><ArrowDownToLine size={16}/>波形样本与标注</a>
        <button className="pilot-button" onClick={()=>void action(async()=>{await api('/auth/logout','POST');setAuth(false);setData(null);navigate('overview');})}>退出登录</button>
      </section>}
    </main>
    </div>
  </div>;
}
