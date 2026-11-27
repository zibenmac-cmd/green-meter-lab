import test from'node:test';import assert from'node:assert/strict';
import{defaultComparison,validateComparison,compareFloor,scopeSQL,demoCampus,demoFloorDaily,demoScopedStats}from'../../lib/campus-v21.mjs';
const now=Date.parse('2026-10-27T12:00:00+08:00'),c={...defaultComparison(now),occupancyConfirmed:true,equipmentConfirmed:true};
const days=(power,seconds=86400,quality=0)=>['2026-10-20','2026-10-21','2026-10-22'].map(date=>({date,kwh:power*seconds/86400,seconds,reference_seconds:quality*seconds}));
test('comparison rejects overlap, weak coverage and too-short minimums',()=>{assert.ok(validateComparison(c));assert.throws(()=>validateComparison({...c,afterFrom:c.beforeTo}),/重叠/);assert.throws(()=>validateComparison({...c,minCoverage:.9}));assert.throws(()=>validateComparison({...c,minDays:2}))});
test('equal observed intensity is not turned into savings by missing time',()=>{const x=compareFloor(days(10),days(10,86400*.96),c,now);assert.equal(x.qualified,true);assert.ok(Math.abs(x.savingRate)<1e-10);assert.ok(x.after.observedDaily<x.before.observedDaily);assert.equal(x.after.equivalentDaily,10)});
test('qualified 20 percent reduction produces draft points and bounded avoided estimate',()=>{const x=compareFloor(days(10),days(8),c,now);assert.equal(x.savingRate,20);assert.equal(x.points,100);assert.equal(x.estimatedAvoided,6)});
test('reference watts, current partial day and missing confirmation cannot qualify',()=>{assert.equal(compareFloor(days(10),days(8,86400,1),c,now).qualified,false);assert.equal(compareFloor(days(10),days(8),{...c,equipmentConfirmed:false},now).qualified,false);const a=days(8);a[0].date='2026-10-27';const x=compareFloor(days(10),a,c,now);assert.equal(x.canCompare,false);assert.equal(x.savingRate,null)});
test('increase and zero baseline are handled without positive rewards',()=>{const x=compareFloor(days(10),days(12),c,now);assert.equal(x.savingRate,-20);assert.equal(x.points,0);assert.ok(x.estimatedAvoided<0);assert.equal(compareFloor(days(0),days(8),c,now).canCompare,false)});
test('scope filter enforces level, location history and identifier validation',()=>{const p=new URLSearchParams({level:'floor',floor:'f-1'}),sql=scopeSQL(p,'ordered',true);assert.match(sql,/valid_from<=ordered.prev/);assert.match(sql,/valid_to.*>=ordered.timestamp/);assert.match(sql,/kind/);assert.throws(()=>scopeSQL(new URLSearchParams({floor:"' OR 1=1"})));assert.throws(()=>scopeSQL(new URLSearchParams({level:'all'})))});
test('campus examples remain separate and filtering conserves total observed use',()=>{const r=demoCampus(now),daily=[{date:'2026-10-20',seconds:86400,kwh:10,reference_kwh:10}],base={daily,kwh:10,reference_kwh:10,covered_seconds:86400,records:1440,peak:1000,appliances:[]},all=demoScopedStats(base,r,{level:'floor',floor:''},now),part=demoScopedStats(base,r,{level:'floor',floor:r.floors[0].id},now);assert.equal(all.locations.length,6);assert.equal(part.locations.length,1);assert.ok(part.kwh<all.kwh);assert.ok(r.devices.every(d=>d.id.startsWith('demo-')));assert.equal(demoFloorDaily(r.floors[0],0,daily,now)[0].reference_seconds,0)});
test('example floor loads are distinct, preserve totals, and stay stable under filtering', () => {
 const roster = demoCampus(now);
 const daily = [{date:'2026-10-20', seconds:86400, kwh:12, reference_kwh:12}];
 const base = {daily, kwh:12, reference_kwh:12, covered_seconds:86400, records:1440, peak:1000, appliances:[]};
 for (const level of ['appliance', 'floor']) {
  const all = demoScopedStats(base, roster, {level, floor:''}, now);
  assert.equal(new Set(all.locations.map(floor => floor.kwh)).size, 6);
  assert.ok(Math.abs(all.locations.reduce((sum, floor) => sum + floor.kwh, 0) - all.kwh) < 1e-9);
  for (const floor of all.locations) {
   const selected = demoScopedStats(base, roster, {level, floor:floor.id}, now);
   assert.deepEqual(selected.locations, [floor]);
   assert.ok(Math.abs(selected.daily[0].kwh - floor.kwh) < 1e-9);
  }
  if (level === 'appliance') assert.equal(all.kwh, base.kwh);
 }
 assert.deepEqual(demoScopedStats({...base, covered_seconds:0}, roster, {level:'appliance', floor:''}, now).locations, []);
});
