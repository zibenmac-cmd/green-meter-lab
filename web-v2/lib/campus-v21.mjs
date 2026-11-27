import {DAY,dayKey,dateRange} from './energy-v2.mjs';
export const agoDay=(n,now=Date.now())=>dayKey(now-n*DAY);
export function defaultComparison(now=Date.now()){return {beforeFrom:agoDay(14,now),beforeTo:agoDay(8,now),afterFrom:agoDay(7,now),afterTo:agoDay(1,now),minCoverage:.95,minDays:3,pointsFactor:5,occupancyConfirmed:false,equipmentConfirmed:false,contextNote:''};}
export function validateComparison(c){const before=dateRange(c.beforeFrom,c.beforeTo),after=dateRange(c.afterFrom,c.afterTo);if(before.end>after.start)throw Error('基准期必须早于措施期，两个时段不能重叠');if(!Number.isFinite(c.minCoverage)||c.minCoverage<.95||c.minCoverage>1||!Number.isInteger(c.minDays)||c.minDays<3||c.minDays>31||!Number.isFinite(c.pointsFactor)||c.pointsFactor<0||c.pointsFactor>100)throw Error('覆盖率至少 95%，每期至少 3 个完整日；积分系数为 0–100');if(typeof c.occupancyConfirmed!=='boolean'||typeof c.equipmentConfirmed!=='boolean'||typeof c.contextNote!=='string'||c.contextNote.length>500)throw Error('请填写有效的可比条件说明');return {...c,before,after};}
export function compareFloor(beforeDaily,afterDaily,c,now=Date.now()){
 function period(rows){const eligible=rows.filter(d=>Date.parse(d.date+'T00:00:00+08:00')+DAY<=now&&d.seconds>=86400*c.minCoverage&&d.seconds<=86400.01&&Number.isFinite(d.kwh)&&d.kwh>=0),seconds=eligible.reduce((s,d)=>s+d.seconds,0),kwh=eligible.reduce((s,d)=>s+d.kwh,0);return {days:eligible.length,seconds,kwh,coverage:eligible.length?seconds/(86400*eligible.length):0,observedDaily:eligible.length?kwh/eligible.length:null,equivalentDaily:seconds?kwh/seconds*86400:null,referenceSeconds:eligible.reduce((s,d)=>s+(d.reference_seconds||0),0)};}
 const before=period(beforeDaily),after=period(afterDaily),reasons=[];const canCompare=before.days>=c.minDays&&after.days>=c.minDays&&before.equivalentDaily>0;
 if(before.days<c.minDays)reasons.push(`基准期完整有效日 ${before.days}/${c.minDays}`);if(after.days<c.minDays)reasons.push(`措施期完整有效日 ${after.days}/${c.minDays}`);if(before.days>=c.minDays&&!(before.equivalentDaily>0))reasons.push('基准期耗电为零，无法计算改善率');
 if(before.referenceSeconds+after.referenceSeconds>0)reasons.push('包含未标定参考功率，暂不入榜');if(!c.occupancyConfirmed)reasons.push('尚未确认两期使用人数与情况可比');if(!c.equipmentConfirmed)reasons.push('尚未确认两期计量范围与设备条件可比');
 const savingRate=canCompare?(before.equivalentDaily-after.equivalentDaily)/before.equivalentDaily*100:null,dailyReduction=canCompare?before.equivalentDaily-after.equivalentDaily:null;
 return {before,after,canCompare,qualified:canCompare&&!reasons.length,reasons,savingRate,dailyReduction,estimatedAvoided:canCompare?dailyReduction*after.seconds/86400:null,points:canCompare&&!reasons.length?Math.max(0,Math.round(savingRate*c.pointsFactor)):null};
}
export function scopeSQL(params,alias='ordered',interval=false){const level=params.get('level')||'appliance',floor=params.get('floor')||'';if(!['appliance','floor'].includes(level)||floor&&!/^[\w.-]{1,64}$/.test(floor))throw Error('无效楼层范围');const at=interval?alias+'.prev':alias+'.timestamp',until=interval?` AND COALESCE(p.valid_to,9223372036854775807)>=${alias}.timestamp`:` AND COALESCE(p.valid_to,9223372036854775807)>${at}`;let sql=`COALESCE((SELECT d.kind FROM devices_v21 d WHERE d.id=${alias}.device_id),'appliance')='${level}'`;if(floor)sql+=` AND EXISTS(SELECT 1 FROM placements_v21 p WHERE p.device_id=${alias}.device_id AND p.valid_from<=${at}${until} AND p.floor_id='${floor}')`;return sql;}
// Campus examples are generated entirely in the browser, never persisted as real data.
export function demoCampus(now=Date.now()){
 const floors=Array.from({length:6},(_,j)=>({id:'demo-f'+(j+1),number:j+1,name:'第 '+(j+1)+' 层'})),devices=floors.flatMap(r=>[{id:'demo-floor-'+r.id,name:r.name+'总表',kind:'floor'},{id:'demo-plug-'+r.id,name:r.name+'实验插座',kind:'appliance'}]),placements=devices.map(d=>({device_id:d.id,floor_id:d.id.replace(/^demo-(floor|plug)-/,''),valid_from:now-40*DAY,valid_to:null}));
 return {floors,devices,placements,unregistered:[],activities:[{id:'demo-a1',title:'待机功耗观察工作坊',kind:'workshop',status:'planned',scheduled_at:null,description:'演示活动：学习读取插座功率，记录待机与运行差异。'},{id:'demo-a2',title:'七日节电习惯挑战',kind:'challenge',status:'planned',scheduled_at:null,description:'演示活动：记录措施与使用条件，比较两期用电。'}],participation:[]};
}
const demoFloorLoads = [1.22, .68, 1.85, .96, 1.48, .52];
function demoFloorWeight(floorNumber) {
 const index = floorNumber - 1;
 return demoFloorLoads[index % demoFloorLoads.length] + Math.floor(index / demoFloorLoads.length) * .003;
}

export function demoFloorDaily(floor,index,baseDaily,now=Date.now()){const change=Date.parse(agoDay(7,now)+'T00:00:00+08:00'),improvements=[.16,.12,.08,-.04,.19,.03,.11,.06,.14];return baseDaily.map((d,j)=>({...d,floor_id:floor.id,kwh:d.kwh*1.6*demoFloorWeight(floor.number)*(Date.parse(d.date+'T00:00:00+08:00')>=change?1-(improvements[index]??.05):1)*(1+.015*Math.sin(j+index)),reference_seconds:0}));}
export function demoScopedStats(base,roster,scope,now=Date.now()){
 const monitored=roster.floors.filter(r=>roster.placements.some(p=>p.floor_id===r.id&&roster.devices.some(d=>d.id===p.device_id&&d.kind===scope.level)));const floors=monitored.filter(r=>!scope.floor||r.id===scope.floor);if(!floors.length||!base.covered_seconds)return {...base,locations:[],daily:[],appliances:[],kwh:0,reference_kwh:0,covered_seconds:0,records:0,peak:0};
 // Allocate the shared plug scenario across floors using fixed weights. The
 // denominator is unchanged by the floor selector, so each floor keeps its share.
 if (scope.level === 'appliance') {
  const weightSum = monitored.reduce((sum, floor) => sum + demoFloorWeight(floor.number), 0);
  const locations = floors.map(floor => {
   const fraction = demoFloorWeight(floor.number) / weightSum;
   return {id:floor.id, name:floor.name, kwh:base.kwh*fraction, seconds:base.covered_seconds*fraction};
  });
  const factor = floors.reduce((sum, floor) => sum + demoFloorWeight(floor.number), 0) / weightSum;
  return {
   ...base, locations, kwh:base.kwh*factor, reference_kwh:base.reference_kwh*factor,
   covered_seconds:base.covered_seconds*factor, records:Math.round(base.records*factor),
   daily:base.daily.map(d=>({...d,kwh:d.kwh*factor,seconds:d.seconds*factor,reference_kwh:d.reference_kwh*factor})),
   appliances:base.appliances.map(a=>({...a,kwh:a.kwh*factor,covered_seconds:a.covered_seconds*factor,running_seconds:a.running_seconds*factor,high_seconds:a.high_seconds*factor,unknown_seconds:a.unknown_seconds*factor,standby_kwh:a.standby_kwh*factor})),
  };
 }
 const locations=[];const daily=base.daily.map(d=>({date:d.date,kwh:0,seconds:0,reference_kwh:0}));for(const r of floors){const rd=demoFloorDaily(r,roster.floors.findIndex(x=>x.id===r.id),base.daily,now);locations.push({id:r.id,name:r.name,kwh:rd.reduce((s,d)=>s+d.kwh,0),seconds:rd.reduce((s,d)=>s+d.seconds,0)});for(const [j,d]of rd.entries()){daily[j].kwh+=d.kwh;daily[j].seconds+=d.seconds;}}
 return {...base,daily,locations,kwh:daily.reduce((s,d)=>s+d.kwh,0),reference_kwh:0,covered_seconds:daily.reduce((s,d)=>s+d.seconds,0),records:Math.round(base.records*floors.length),appliances:[],peak:base.peak*1.8};
}
