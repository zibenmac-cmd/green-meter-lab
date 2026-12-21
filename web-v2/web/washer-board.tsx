import {useEffect, useState} from 'react';
import {Activity, Bell, BellRing, Check, ChevronRight, Clock3, Info, MapPin, QrCode, RefreshCw, WashingMachine, X} from 'lucide-react';
import { MINUTE, ranked, reminderReady } from '../lib/washer-status.mjs';
import { MeterSource } from './meter-source';
import './washer-board.css';

type Device = {
  name:string; device_id:string; data_source?:string; floor_number?:number|null; location?:string;
  reading_at?:number|null; active_cycle_started_at:number|null; last_finished_at?:number|null;
  phase?:string|null; power:number|null; quality:string|null; state:string; collecting:boolean;
  eta?:{min_minutes:number|null;max_minutes:number|null;source:string;sample_count:number;status:string}|null;
};
type Card = Device & {status:string;place:{floor:string;name:string;label:string}};
const words:Record<string,string>={idle:'空闲可用',soon:'快好了',running:'运行中',finished:'刚洗完',paused:'洗程未结束',offline:'设备离线',disabled:'插座已断电',unknown:'状态待确认'};
const phase:Record<string,string>={spin:'脱水中',heat:'加热中',wash:'洗涤或漂洗中',rinse:'漂洗中',water:'进排水中',idle:'洗程暂停'};
const clock=(at:number)=>new Date(at).toLocaleTimeString('zh-CN',{timeZone:'Asia/Macau',hour12:false,hour:'2-digit',minute:'2-digit'});
function wait(d:Card) {
  const a=d.eta?.min_minutes, b=d.eta?.max_minutes;
  return a!=null&&b!=null?`约剩 ${a===b?a:a+'–'+b} 分钟`:'';
}
function until(d:Card,now:number){
  const a=d.eta?.min_minutes,b=d.eta?.max_minutes;
  if(a==null||b==null)return '';
  const start=now+a*MINUTE, end=now+b*MINUTE;
  const next=(at:number)=>Math.floor((at+8*3600000)/86400000);
  const fmt=(at:number)=> (next(at)>next(now)?'明天 ':'')+clock(at);
  return '预计 '+fmt(start)+(a===b?'':'–'+(next(end)>next(start)?fmt(end):clock(end)))+' 洗完';
}
function explain(d:Card,now:number) {
  switch(d.status){
    case 'idle':return '未检测到洗衣活动，取衣情况请到场确认。';
    case 'finished':return `${Math.max(0,Math.floor((now-d.last_finished_at!)/MINUTE))} 分钟前停机，可能还有衣物待取。`;
    case 'offline':return '暂时收不到设备数据，无法确认是否空闲。';
    case 'disabled':return '插座未供电，请选择其他机位。';
    case 'unknown':return '暂无可靠的实时读数，请稍后再看。';
    case 'paused':return '机器暂时停转，洗程尚未确认结束。';
    default: return until(d,now) || (d.eta?.status==='overdue'?'已超过常用时长，等待停机。':d.eta?.status==='collecting'?`暂时无法估时，已记录 ${d.eta.sample_count}/3 次洗程。`:'尚未收到开始时间，暂时无法估时。');
  }
}
function duration(d:Card,now:number){
  if(!['running','soon','paused'].includes(d.status))return '';
  const mins=d.active_cycle_started_at==null?null:Math.max(0,Math.floor((now-d.active_cycle_started_at)/MINUTE));
  return [phase[d.phase??''],mins===null?'':mins?`已洗 ${mins} 分钟`:'刚开始'].filter(Boolean).join(' · ');
}

export function demoMachines(now:number){
  const machine=(i:number,floor:number,state:string,extra:object={})=>({
    device_id:'demo-'+i,name:'洗衣机 0'+i,data_source:'demo',floor_number:floor,location:floor===1?'东侧洗衣房':'西侧洗衣房',
    gateway_online:true,collecting:true,state,state_at:now,reading_at:now,active_cycle_started_at:null,power:null,quality:null,...extra,
  });
  return [
    machine(1,1,'standby'),
    machine(2,1,'running',{active_cycle_started_at:now-36*MINUTE,phase:'spin',eta:{status:'finishing',min_minutes:1,max_minutes:6,source:'spin_anchor',sample_count:3}}),
    machine(3,2,'running',{active_cycle_started_at:now-18*MINUTE,phase:'rinse',eta:{status:'ready',min_minutes:21,max_minutes:27,source:'device_history',sample_count:5}}),
    machine(4,2,'off',{last_finished_at:now-4*MINUTE}),
    machine(5,3,'unknown',{gateway_online:false,collecting:false,offline:true,reading_at:now-42*MINUTE}),
    machine(6,3,'running',{active_cycle_started_at:now-12*MINUTE,phase:'wash',eta:{status:'collecting',min_minutes:null,max_minutes:null,source:'insufficient_samples',sample_count:2}}),
  ];
}

function WasherArt(){
  return <svg className="wash-art" viewBox="0 0 210 190" aria-hidden="true" fill="none">
    <ellipse cx="104" cy="176" rx="89" ry="8" fill="#062f29" opacity=".26"/>
    <g transform="rotate(7 116 94)">
      <rect x="65" y="23" width="111" height="142" rx="14" fill="#8ebda4"/>
      <rect x="54" y="23" width="111" height="142" rx="14" fill="#eff7de"/>
      <path d="M54 53h111" stroke="#a7c4b1" strokeWidth="2"/>
      <rect x="65" y="34" width="31" height="7" rx="3.5" fill="#91b9a6"/>
      <circle cx="148" cy="38" r="7.5" fill="#287364"/><circle cx="128" cy="38" r="3" fill="#e9974d"/>
      <circle cx="109" cy="105" r="42" fill="#a6c9ae"/><circle cx="109" cy="104" r="36" fill="#23594d"/>
      <circle cx="109" cy="104" r="30" fill="#418773"/>
      <path d="M79 104Q94 93 109 106T139 104A30 30 0 0 1 79 104" fill="#bcecaa"/>
      <path d="M83 119q14-12 27-4t24 5a30 30 0 0 1-51-1" fill="#6bc5a6"/>
      <path d="M87 96q3-10 15-14" stroke="white" opacity=".75" strokeWidth="4" strokeLinecap="round"/>
    </g>
    <g fill="#dbf6ac"><path d="M30 51q1 14 13 15-12 1-13 15-1-14-13-15 12-1 13-15M178 4q1 10 10 11-9 1-10 11-1-10-10-11 9-1 10-11"/>
      <circle cx="43" cy="28" r="4"/><circle cx="185" cy="116" r="4"/></g>
    <g stroke="#d1f4d6" strokeWidth="2.5"><circle cx="193" cy="90" r="9"/><circle cx="29" cy="139" r="7"/></g>
  </svg>;
}

const floorKey='gml-washer-floor';
const alertKey='gml-washer-wait';
function savedAlerts():Record<string,number>{
  try{return JSON.parse(sessionStorage.getItem(alertKey)||'{}')||{};}catch{return {};}
}
export default function WasherBoard({devices,now,selected,sample,pick,details,refresh,sticker,owner,manage}:{
  devices:Device[]; now:number; selected:string; sample:boolean; pick:(id:string)=>void;
  details:(id:string,section:'usage'|'cycles')=>void; refresh:()=>void; sticker:(d:Device)=>void;owner:boolean;manage:()=>void;
}){
  const [floor,setFloor]=useState(()=>{try{return sample||selected?'all':localStorage.getItem(floorKey)||'all';}catch{return 'all';}});
  const [idle,setIdle]=useState(false);
  const [example,setExample]=useState('');
  const [watch,setWatch]=useState(savedAlerts);
  const [notice,setNotice]=useState('');
  const [cooldown,setCooldown]=useState(false);
  const [stamp,setStamp]=useState({at:now,received:Date.now()});
  const [tick,setTick]=useState(Date.now);
  useEffect(()=>setStamp({at:now,received:Date.now()}),[now]);
  useEffect(()=>{const timer=setInterval(()=>setTick(Date.now()),5000);return()=>clearInterval(timer);},[]);
  useEffect(()=>{if(cooldown){const t=setTimeout(()=>setCooldown(false),5000);return()=>clearTimeout(t);}},[cooldown]);
  const checked=sample||stamp.at!==now?now:now+Math.max(0,tick-stamp.received);
  const cards:Card[]=ranked(devices,checked);
  const real=cards.filter(d=>d.data_source!=='simulator');
  const floors=Array.from(new Set(real.map(d=>String(d.floor_number??'?')))).sort((a,b)=>(Number(a)||101)-(Number(b)||101));
  const group=real.length>1 && floors.includes(floor)?floor:'all';
  const within=real.filter(d=>group==='all'||String(d.floor_number??'?')===group);
  const free=within.filter(d=>d.status==='idle');
  const shown=idle&&real.length>1?free:within;
  const other=real.find(d=>d.status==='idle'&&!within.includes(d));
  // QR links always open the requested machine, even with a saved floor preference.
  const choice=sample?example:selected;
  const focus=cards.find(d=>d.device_id===choice && (shown.includes(d)||d.data_source==='simulator'&&!idle&&group==='all'))??shown[0];
  const best=free[0]??within.find(d=>d.eta?.max_minutes && ['soon','running'].includes(d.status));
  const busy=within.filter(d=>['soon','running','paused'].includes(d.status)).length;
  const choose=(id:string)=>sample?setExample(id):pick(id);
  const headline=free.length?`${free[0].place.label} 空闲`:other?`本层暂无空闲，${other.place.label} 空闲`:best?`${best.place.label} 预计最早洗完，${wait(best)}`:busy===within.length&&busy?'全部在洗，暂无可靠的结束时间':'暂时没有确认空闲的机位';
  function filter(value:string){
    setFloor(value);setIdle(false);choose('');
    if(!sample)try{localStorage.setItem(floorKey,value);}catch{/* Private browsing */}
  }
  useEffect(()=>{
    if(sample)return;
    try{sessionStorage.setItem(alertKey,JSON.stringify(watch));}catch{}
    const ready=devices.filter(d=>watch[d.device_id]!=null && reminderReady(d,watch[d.device_id],checked));
    if(!ready.length)return;
    const names=ranked(ready,now).map((d:Card)=>d.place.label).join('、');
    const body=names+' 已空闲，取衣情况请到场确认。';
    setNotice(body);
    if('Notification' in window && Notification.permission==='granted'){
      try{new Notification('洗衣机空闲提醒',{body,tag:'gml-washer'});}catch{/* In-page reminder remains available. */}
    }
    setWatch(old=>{const next={...old};ready.forEach(d=>delete next[d.device_id]);return next;});
  },[devices,now,sample,watch,checked]);
  async function toggle(d:Card){
    if(watch[d.device_id]!=null){
      setWatch(old=>{const next={...old};delete next[d.device_id];return next;});
      setNotice('已取消本机提醒。');return;
    }
    setWatch(old=>({...old,[d.device_id]:Math.max(d.reading_at??0,now)}));
    let enabled=false;
    try{
      if('Notification' in window){
        enabled=(Notification.permission==='default'?await Notification.requestPermission():Notification.permission)==='granted';
      }
    }catch{/* Mobile browsers may only support in-page reminders. */}
    setNotice((enabled?'已开启本机通知。':'已开启页内提醒。')+'请保持此页在前台，返回时会重新检查。关闭页面后不会提醒。');
  }
  const tests=cards.filter(d=>d.data_source==='simulator');
  const single=real.length===1 && !tests.length;
  const isTest=focus?.data_source==='simulator';
  const canWatch=focus && !sample && !isTest && focus.data_source==='meter' &&
    (['running','soon','paused','finished'].includes(focus.status)||watch[focus.device_id]!=null);
  function row(d:Card){
    return <button key={d.device_id} type="button" className="wash-row" data-kind={d.status}
      aria-pressed={d===focus} onClick={()=>{if(d.data_source==='simulator'){setFloor('all');setIdle(false);}choose(d.device_id);document.querySelector('.wash-board')?.scrollIntoView({block:'start'});}}>
      <span className="wash-icon"><WashingMachine size={23}/></span>
      <span className="wash-id"><strong>{d.place.floor} · {d.place.name}</strong>
        <small>{[d.location,duration(d,now)|| (d.status==='finished'?'可能还有衣物待取':d.status==='running'?'时间待估算':d.status==='idle'?'未检测到洗衣活动':d.reading_at?'上次读数 '+clock(d.reading_at):'等待读数')].filter(Boolean).join(' · ')}</small>
        {d.data_source!=='meter'&&!sample&&<MeterSource source={d.data_source}/>}</span>
      <span className="wash-badge">{!sample&&watch[d.device_id]!=null&&<BellRing size={13}/>}{d.data_source==='simulator'?'模拟 · ':''}{words[d.status]}
        {['soon','running'].includes(d.status)&&<small>{wait(d)||'暂无法估时'}</small>}</span>
      <ChevronRight size={16} aria-hidden="true"/>
    </button>;
  }
  return <section className="wash-board pilot-anchor" id="overview" tabIndex={-1} aria-label="洗衣机空闲查询">
    <div className="wash-title"><h1>洗衣房</h1>
      <button type="button" onClick={()=>{refresh();setCooldown(true);}} disabled={sample||cooldown} aria-label="刷新洗衣机状态">
        {sample?'演示数据':clock(now)+' 更新'}{!sample&&<RefreshCw size={14}/>}
      </button>
    </div>
    {real.length>1&&<div className="wash-filters" role="group" aria-label="筛选洗衣机">
      <button aria-pressed={!idle&&group==='all'} onClick={()=>filter('all')}>全部 {real.length}</button>
      <button aria-pressed={idle} onClick={()=>{setIdle(x=>!x);choose('');}}><Check size={14}/>只看空闲 {free.length}</button>
      {floors.map(n=><button key={n} aria-pressed={group===n} onClick={()=>filter(n)}>{n==='?'?'楼层待确认':n+' 楼'}</button>)}
    </div>}
    {notice&&<div className="wash-note" role="status"><BellRing size={17}/><span>{notice}</span><button onClick={()=>setNotice('')} aria-label="关闭提示"><X size={16}/></button></div>}
    {!single&&within.length>0&&<div className="wash-tip" aria-live="polite"><MapPin size={17}/><strong>{headline}</strong>
      {(other&&!free.length||best&&focus!==best)&&<button onClick={()=>{const next=other&&!free.length?other:best;if(next){setFloor('all');setIdle(false);choose(next.device_id);}}}>查看</button>}</div>}
    {focus&&<div className="wash-feature" data-kind={focus.status}>
      <div className="wash-copy" aria-live="polite">
        <div className="wash-location"><MapPin size={18}/>{focus.place.label}</div>
        <h2>{isTest?'模拟 · ':''}{words[focus.status]}</h2>
        {['soon','running'].includes(focus.status)&&wait(focus)&&<strong className="wash-eta">{wait(focus)}</strong>}
        {duration(focus,now)&&<p className="wash-progress">{duration(focus,now)}</p>}
        <p>{explain(focus,now)}</p>
        {canWatch&&<button className="wash-alert" onClick={()=>void toggle(focus)}>
          {watch[focus.device_id]!=null?<><BellRing size={16}/>已开启 · 取消提醒</>:<><Bell size={16}/>空闲时提醒我</>}
        </button>}
      </div>
      <WasherArt/>
      <div className="wash-reading">
        <MeterSource source={focus.data_source}/>
        <span>{focus.reading_at?'最近读数 '+clock(focus.reading_at):'暂无读数'}</span>
        {focus.eta?.source==='spin_anchor'?<span>按脱水阶段估算</span>:focus.eta?.sample_count&&wait(focus)?<span>参考 {focus.eta.sample_count} 次洗程</span>:null}
      </div>
    </div>}
    {!real.length&&!tests.length&&<p className="pilot-panel">暂时没有已绑定的洗衣机。</p>}
    {real.length>1&&idle&&!free.length&&<div className="wash-note">当前筛选下暂无空闲机位。<button onClick={()=>setIdle(false)}>查看其他状态</button></div>}
    {focus&&!sample&&<div className="wash-shortcuts">
      <button onClick={()=>details(focus.device_id,'usage')}><Activity size={17}/>用电统计</button>
      <button onClick={()=>details(focus.device_id,'cycles')}><Clock3 size={17}/>洗程记录</button>
      <button onClick={()=>sticker(focus)}><QrCode size={17}/>本机二维码</button>
    </div>}
    {!single&&shown.length>0&&<div className="wash-list"><div className="wash-sub"><h2>{group==='all'?'全部机位':group==='?'?'楼层待确认':group+' 楼机位'}</h2>
      <span>空闲 {free.length} · 在洗 {busy} · 其他 {within.length-free.length-busy}</span></div>
      <div className="wash-rows">{shown.map(row)}</div></div>}
    {tests.length>0&&!idle&&group==='all'&&<details className="wash-tests"><summary>虚拟电表（{tests.length} 台，不计入空闲）</summary><div className="wash-rows">{tests.map(row)}</div></details>}
    <details className="wash-help"><summary><Info size={15}/>怎么看这些状态？</summary>
      <p>机器停转时，桶里仍可能有衣物。刚洗完的 15 分钟内单独提示，洗程中途暂停也不算空闲。</p>
      <p>至少有 3 次有效洗程才估时，临近结束时再结合脱水情况判断。预计剩余不超过 8 分钟时显示“快好了”。时间仅供参考，机器仍可能继续漂洗。</p>
      <p>页面在前台时每 20 秒检查一次。超过 60 秒没有新读数，就不再推荐这台机器。提醒只在当前浏览器页面生效。</p>
    </details>
    {owner&&!sample&&<button className="pilot-button wash-manage" onClick={manage}>管理洗衣机和位置</button>}
  </section>;
}
