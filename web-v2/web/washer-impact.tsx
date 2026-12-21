import {useEffect, useState} from 'react';
import {Leaf} from 'lucide-react';
import {formatApiError} from './quota-guard';
type Impact={
  days:{date:string;seconds:number;kwh:number}[];hours:number[];machines:number;
  current:number|null;previous:number|null;cost:number|null;emissions:number|null;avoided:number|null;
  coverage:number;previous_coverage:number;reference:boolean;limited:boolean;tariff:number;carbon:number;
};
const num=(v:number|null)=>v==null?'—':Math.abs(v).toFixed(3);
export function ImpactPanel({api}:{api:(path:string)=>Promise<Impact>}){
  const [days,setDays]=useState(7);
  const [data,setData]=useState<Impact|null>(null);
  const [error,setError]=useState('');
  const [idx,setIndex]=useState(-1);
  useEffect(()=>{
    let live=true;
    setError('');setData(null);setIndex(-1);
    api('/pilot/impact?days='+days).then(value=>{if(live)setData(value);})
      .catch(e=>{if(live)setError(formatApiError(e));});
    return ()=>{live=false;};
  },[days,api]);
  const max=Math.max(0.001,...(data?.days.map(d=>d.kwh)??[]));
  const peak=Math.max(0,...(data?.hours??[]));
  const pick=data?.days[idx<0?days-1:idx];
  return <section className="pilot-panel pilot-anchor wash-impact" id="impact" tabIndex={-1}>
    <div className="pilot-panel-head"><h2><Leaf size={20}/>洗衣房节能统计</h2>
      <div className="wash-filters">{[7,30].map(n=><button key={n} aria-pressed={days===n} onClick={()=>setDays(n)}>近 {n} 天</button>)}</div>
    </div>
    {error?<p role="alert">{error}</p>:!data?<p role="status">正在汇总完整自然日…</p>:<>
      <p className="pilot-hint">{data.days[0].date} 至 {data.days.at(-1)?.date} · {data.machines} 台实物电表 · 读数覆盖 {(data.coverage*100).toFixed(1)}%</p>
      <dl className="pilot-metrics">
        <div><dt>记录用电量</dt><dd>{num(data.current)} kWh</dd></div>
        <div><dt>估算电费</dt><dd>{num(data.cost)} 元</dd></div>
        <div><dt>估算排放</dt><dd>{num(data.emissions)} kg CO₂</dd></div>
        <div><dt>较前 {days} 天{data.avoided!=null&&data.avoided<0?'增排':'减排'}估算</dt><dd>{data.avoided==null?'暂不可比':num(data.avoided)+' kg CO₂'}</dd></div>
      </dl>
      {data.limited&&<p className="pilot-banner">已达到本次查询上限，较早日期可能不完整，已暂停减排比较。</p>}
      <h3>每天用了多少电</h3>
      <p aria-live="polite">{pick?.date} · {pick?.seconds?num(pick.kwh)+' kWh':'缺少有效记录'}</p>
      <div className="wash-bars">{data.days.map((d,i)=><button key={d.date} title={d.date}
        aria-label={d.date+' '+(d.seconds?num(d.kwh)+' 千瓦时':'缺少记录')} aria-pressed={i===(idx<0?days-1:idx)}
        onClick={()=>setIndex(i)}><i style={{height:Math.max(2,d.kwh/max*100)+'%',background:d.seconds?undefined:'#bec8c2'}}/></button>)}</div>
      <div className="wash-axis"><span>{data.days[0].date.slice(5)}</span><span>点选日期查看读数</span><span>{data.days.at(-1)?.date.slice(5)}</span></div>
      <h3>洗衣高峰时段</h3>
      {peak>0?<><p>开洗次数最多的时段为 {data.hours.flatMap((v,i)=>v===peak?[i+' 时']:[]).join('、')}，各 {peak} 次。</p>
        <div className="wash-bars wash-hours">{data.hours.map((n,h)=><span key={h} title={h+' 时 · '+n+' 次'}><i style={{height:Math.max(2,n/peak*100)+'%'}}/></span>)}</div>
        <div className="wash-axis"><span>0 时</span><span>6 时</span><span>12 时</span><span>18 时</span><span>23 时</span></div></>:<p>暂无已结束的洗程记录，无法判断高峰。</p>}
      <p className="pilot-hint">按澳门时间统计截至昨天的已绑定实机。高峰按已结束或推断结束的洗程开始时间计算。断线不补算，灰色表示缺失。电价 {data.tariff} 元/kWh，排放系数 {data.carbon} kg CO₂/kWh{data.carbon===0.785?'（计划默认值）':''}。</p>
      <p className="pilot-hint">{data.reference?'含未标定参考读数，仅供观察趋势。':''}仅在两期均已标定、覆盖率均达到 95% 且相差不超过 2 个百分点时比较。用电变化也会受洗衣次数影响。</p>
    </>}
  </section>;
}
