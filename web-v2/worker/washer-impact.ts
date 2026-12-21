import { DAY, dayKey, ZONE } from '../lib/energy-v2.mjs';
import { readingSource } from '../lib/meter-source.mjs';
import { readBindings } from './collector';

// Staff-only. Complete local days only. Never run from the polling route.
// The primary key orders each device's samples. Cap the oldest rows instead
// of allowing a large installation to consume the daily D1 budget in one click.
const ROW_BUDGET = 270_000;
const TTL = 6 * 3600_000;
const memo = new WeakMap<D1Database,Map<string,{expires:number;data:Promise<Impact>}>>();
type Day = { date:string;kwh:number;seconds:number;reference:boolean };
type Impact = {
  days:Day[]; hours:number[]; machines:number; current:number|null; previous:number|null;
  coverage:number; previous_coverage:number; limited:boolean; difference:number|null; reference:boolean;
};

async function aggregate(db:D1Database, ids:string[], count:number, end:number):Promise<Impact>{
  const start=end-2*count*DAY;
  const days:Day[]=Array.from({length:2*count},(_,i)=>({date:dayKey(start+i*DAY),kwh:0,seconds:0,reference:false}));
  const hours=Array(24).fill(0);
  let limited=false;
  const limit=Math.floor(ROW_BUDGET/Math.max(ids.length,1));
  for (const id of ids) {
    const rows=await db.prepare(`WITH recent AS (
      SELECT timestamp,session_id,power,energy,quality FROM readings_v2
      WHERE device_id=?1 AND timestamp BETWEEN ?2-60000 AND ?3+60000
      ORDER BY timestamp DESC LIMIT ?4
    ), pairs AS (
      SELECT *, lag(timestamp) OVER w t0, lag(energy) OVER w e0,
        lag(power) OVER w p0, lag(quality) OVER w q0, lag(session_id) OVER w s0
      FROM recent WINDOW w AS (ORDER BY timestamp)
    ), spans AS (
      SELECT max(t0,?2) a,min(timestamp,?3) b,quality,
        CASE WHEN energy IS NOT NULL AND e0 IS NOT NULL THEN (energy-e0)/(timestamp-t0)
          ELSE (power+p0)/7200000000.0 END rate
      FROM pairs WHERE timestamp>?2 AND t0<?3 AND timestamp-t0 BETWEEN 1 AND 60000
        AND session_id=s0 AND quality=q0 AND (energy IS NULL OR e0 IS NULL OR energy>=e0)
        AND session_id NOT GLOB 'gml-sim-*' AND session_id NOT GLOB 'pc-sim-*'
        AND session_id NOT GLOB 'poll-washer-*' AND session_id NOT GLOB 'seed-washer-*'
    ), edges AS (
      SELECT *, CAST((a-?2)/86400000 AS INTEGER) idx FROM spans WHERE rate IS NOT NULL
    ), parts AS (
      SELECT idx,quality,rate,min(b,?2+(idx+1)*86400000)-a ms FROM edges
      UNION ALL
      SELECT idx+1,quality,rate,b-(?2+(idx+1)*86400000) FROM edges WHERE b>?2+(idx+1)*86400000
    )
    SELECT idx,sum(rate*ms) kwh,sum(ms) ms,max(quality='reference') ref FROM parts GROUP BY idx
    UNION ALL SELECT -1,0,count(*),0 FROM recent`)
      .bind(id,start,end,limit).all<{idx:number;kwh:number;ms:number;ref:number}>();
    for(const row of rows.results) {
      if(row.idx===-1){if(row.ms>=limit)limited=true;continue;}
      const day=days[row.idx];
      day.kwh+=row.kwh;
      day.seconds+=row.ms/1000;
      day.reference ||= Boolean(row.ref);
    }
    const events=await db.prepare(`SELECT CAST((started_at+${ZONE})/3600000 AS INTEGER)%24 h,count(*) n
      FROM pilot_wash_cycles WHERE device_id=? AND started_at>=? AND started_at<?
      AND outcome IN ('complete','suspected_finished') AND ended_at>started_at
      AND id NOT GLOB '*gml-sim-*' GROUP BY h`).bind(id,end-count*DAY,end).all<{h:number;n:number}>();
    for(const {h,n} of events.results)hours[h]+=n;
  }
  function total(list:Day[]){
    const covered=list.reduce((s,d)=>s+d.seconds,0);
    return { value:covered?list.reduce((s,d)=>s+d.kwh,0):null,
      coverage:covered/(count*86400*Math.max(1,ids.length)), reference:list.some(d=>d.reference) };
  }
  const before=total(days.slice(0,count)), after=total(days.slice(count));
  const reference=after.reference||before.reference;
  const comparable=!limited && !reference && Math.min(before.coverage,after.coverage)>=.95 &&
    Math.abs(before.coverage-after.coverage)<=.02;
  return {days:days.slice(count),hours,machines:ids.length,current:after.value,previous:before.value,
    coverage:after.coverage,previous_coverage:before.coverage,reference,limited,
    difference:comparable&&before.value!=null&&after.value!=null?before.value-after.value:null};
}

export async function washerImpact(db:D1Database,count:number,config:{tariff:number;carbon:number},now=Date.now()){
  if(count!==7&&count!==30)throw Error('统计区间只支持 7 天或 30 天');
  const bindings=await readBindings(db);
  const live=await db.prepare('SELECT payload, device_id FROM live_v2 WHERE device_id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(bindings.map(b=>b.device_id))).all<{payload:string;device_id:string}>();
  const ids=live.results.filter(d=>readingSource(JSON.parse(d.payload))==='meter').map(d=>d.device_id).sort();
  const end=Math.floor((now+ZONE)/DAY)*DAY-ZONE;
  const key=JSON.stringify([end,count,ids]);
  let cache=memo.get(db);
  if(!cache){cache=new Map();memo.set(db,cache);}
  let entry=cache.get(key);
  if(!entry||now>=entry.expires){
    if(cache.size>=6)cache.delete(cache.keys().next().value!);
    entry={expires:now+TTL,data:aggregate(db,ids,count,end)};
    cache.set(key,entry);
  }
  try{
    const r=await entry.data;
    return {...r,tariff:config.tariff,carbon:config.carbon,
      cost:r.current==null?null:r.current*config.tariff,
      emissions:r.current==null?null:r.current*config.carbon,
      avoided:r.difference==null?null:r.difference*config.carbon};
  }catch(e){cache.delete(key);throw e;}
}
