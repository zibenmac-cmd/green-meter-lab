import test from'node:test';import assert from'node:assert/strict';
import{CONFIG,analyseRows,dateRange,validateRows,csvRows,toCSV,recommendations,demoData,dayKey}from'../../lib/energy-v2.mjs';
const t=Date.parse('2026-10-25T12:00:00+08:00'),appliances=[{id:'lamp',name:'灯',rated_power:1000},{id:'unknown',name:'未标记',rated_power:0}],r=(offset,power=1000,extra={})=>({device_id:'m',timestamp:t+offset*1000,power,energy:null,quality:'reference',session_id:'s',appliance_id:'lamp',state:'running',...extra});
const analyse=rows=>analyseRows(rows,appliances,'2026-10-25','2026-10-25',CONFIG);
test('one hour of 1000 W integrates to 1 kWh and 3600 observed seconds',()=>{const s=analyse(Array.from({length:61},(_,j)=>r(j*60)));assert.ok(Math.abs(s.kwh-1)<1e-10);assert.equal(s.covered_seconds,3600);assert.equal(s.appliances[0].running_seconds,3600)});
test('missing time and changed sessions are excluded rather than counted as savings',()=>{const s=analyse([r(0),r(60),r(240),r(300,1000,{session_id:'new'})]);assert.ok(Math.abs(s.kwh-1/60)<1e-10);assert.equal(s.covered_seconds,60);assert.equal(s.gaps,2)});
test('counter reset does not produce negative use or savings',()=>{const s=analyse([r(0,500,{quality:'calibrated',energy:10}),r(60,500,{quality:'calibrated',energy:10.1}),r(120,500,{quality:'calibrated',energy:0})]);assert.ok(Math.abs(s.kwh-.1)<1e-8);assert.equal(s.resets,1);assert.equal(s.covered_seconds,60)});
test('midnight is split proportionally, not assigned entirely to the next day',()=>{const a=Date.parse('2026-10-25T23:59:30+08:00'),s=analyseRows([r(0,1000,{timestamp:a}),r(60,1000,{timestamp:a+60000})],appliances,'2026-10-25','2026-10-26');assert.equal(s.daily.length,2);for(const d of s.daily){assert.equal(d.seconds,30);assert.ok(Math.abs(d.kwh-1/120)<1e-10)}});
test('date clipping includes an interval crossing the end of a selected day',()=>{const a=Date.parse('2026-10-25T23:59:30+08:00'),s=analyse([r(0,1000,{timestamp:a}),r(60,1000,{timestamp:a+60000})]);assert.equal(s.covered_seconds,30);assert.ok(Math.abs(s.kwh-1/120)<1e-10)});
test('switching appliances does not give the old low-power appliance the new peak',()=>{const s=analyse([r(0,80),r(60,1800,{appliance_id:'unknown'})]);assert.equal(s.appliances[0].peak,80);assert.ok(Math.abs(s.kwh-80/60/1000)<1e-10)});
test('device counters are partitioned and cannot cross between devices',()=>{const s=analyse([r(0),r(1,10000,{device_id:'other'}),r(60),r(61,10000,{device_id:'other'})]);assert.equal(s.covered_seconds,120);assert.ok(Math.abs(s.kwh-11/60)<1e-8)});
test('unknown states do not enter running duration numerator',()=>{const s=analyse([r(0,1000,{state:'unknown'}),r(60)]);assert.equal(s.appliances[0].running_seconds,0);assert.equal(s.appliances[0].unknown_seconds,60)});
test('reference power cannot claim a metered counter and no timezone is rejected',()=>{assert.throws(()=>validateRows([{device_id:'m',timestamp:new Date(t).toISOString(),estimated_power_w:10,quality:'reference',energy_kwh:1}]),/未标定/);assert.throws(()=>validateRows([{device_id:'m',timestamp:'2026-10-25T12:00:00',power_w:10}]),/时区/)});
test('CSV preserves reference quality, null counter and commas in labels',()=>{const row=r(0,300),parsed=csvRows(toCSV([row]));assert.equal(parsed[0].power,300);assert.equal(parsed[0].quality,'reference');assert.equal(parsed[0].energy,null);assert.throws(()=>csvRows('device_id,timestamp,power_w\nm,2026-10-25T12:00:00Z,'),/功率无效/)});
test('invalid dates and long ranges are rejected',()=>{assert.throws(()=>dateRange('2026-02-30','2026-03-01'));assert.throws(()=>dateRange('2026-01-01','2026-03-01'));assert.throws(()=>dateRange('','2026-10-25'))});
test('demonstration is deterministic, distinct from actual records and has unique timestamps',()=>{const d=demoData(t,7);assert.equal(new Set(d.rows.map(r=>r.device_id+'|'+r.timestamp)).size,d.rows.length);const s=analyseRows(d.rows,d.appliances,dayKey(t-6*86400000),dayKey(t));assert.ok(s.kwh>0);assert.ok(s.appliances.find(a=>a.id==='computer').peak<1000);assert.ok(recommendations(s).some(x=>x.type==='goal'&&x.detail.includes('情景估算')))});
test('downsampled gateway rows preserve exact 1s energy via estimated_energy_kwh and rule state_source',()=>{
 const rows=validateRows([
  {device_id:'washer-01',timestamp:new Date(t).toISOString(),session_id:'s1',estimated_power_w:2,estimated_energy_kwh:0,quality:'reference',state:'standby',state_source:'rule'},
  {device_id:'washer-01',timestamp:new Date(t+29000).toISOString(),session_id:'s1',estimated_power_w:2,estimated_energy_kwh:2*29/3600000,quality:'reference',state:'standby',state_source:'rule'},
  {device_id:'washer-01',timestamp:new Date(t+30000).toISOString(),session_id:'s1',estimated_power_w:360,estimated_energy_kwh:(2*29+181)/3600000,quality:'reference',state:'running',state_source:'rule'},
  {device_id:'washer-01',timestamp:new Date(t+40000).toISOString(),session_id:'s1',estimated_power_w:360,estimated_energy_kwh:(2*29+181+3600)/3600000,quality:'reference',state:'running',state_source:'rule'},
 ],t+50000);
 assert.equal(rows[2].state_source,'rule');
 const s=analyseRows(rows,appliances,'2026-10-25','2026-10-25',CONFIG);
 assert.ok(Math.abs(s.kwh-(2*29+181+3600)/3600000)<1e-10);
 assert.equal(s.reference_kwh,s.kwh);
 assert.equal(csvRows(toCSV(rows))[0].energy,null);
});
