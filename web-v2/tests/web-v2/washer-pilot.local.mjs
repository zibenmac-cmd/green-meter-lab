// Run only against an isolated local Wrangler database.
import assert from 'node:assert/strict';

const base = 'http://127.0.0.1:8795';
const suffix = crypto.randomUUID().slice(0,8);
const device = 'washer-fixture-'+suffix;
let cookie = '';
async function call(path, method='GET', body, status=200, token) {
  const response = await fetch(base+'/api'+path,{ method, headers:{
    Origin:base, ...(cookie?{Cookie:cookie}:{}), ...(token?{Authorization:'Bearer '+token}:{}),
    ...(body?{'Content-Type':'application/json'}:{}),
  }, body:body?JSON.stringify(body):undefined });
  const data = await response.json();
  assert.equal(response.status,status,path+' '+JSON.stringify(data));
  if(path==='/auth/login') cookie=response.headers.get('set-cookie').split(';')[0];
  return data;
}

const publicPilot = await call('/pilot','GET',undefined,200);
assert.equal(publicPilot.viewer?.role,'public');
assert.equal(publicPilot.diagnostic,undefined);
assert.deepEqual(publicPilot.devices,[]);
await call('/pilot/alerts','GET',undefined,401);
await call('/pilot/alerts','PUT',{enabled:false},401);
await call('/pilot/alerts/test','POST',{},401);
await call('/pilot/binding','DELETE',{device_id:device},401);
await call('/pilot/binding','PUT',{device_id:device,name:'未登录尝试'},401);
await call('/pilot/cycle','POST',{action:'create',device_id:device,started_at:Date.now()-60000},401);
await call('/pilot/members','GET',undefined,401);
await call('/auth/login','POST',{key:'local-washer-test-only'});
assert.equal((await call('/pilot')).binding,null);
assert.deepEqual(await call('/pilot/alerts'),{enabled:false,timeout_minutes:15,has_webhook:false});
await call('/pilot/alerts','PUT',{enabled:true,webhook_url:'https://localhost/'},400);
assert.deepEqual(await call('/pilot/alerts','PUT',{enabled:false,timeout_minutes:25}),{
  enabled:false,timeout_minutes:25,has_webhook:false,
});
assert.equal((await call('/pilot')).viewer?.role,'owner');
assert.deepEqual((await call('/pilot/members')).editors,[]);
const {key} = await call('/collector/bind','POST',{device_id:device});
await call('/pilot/binding','PUT',{device_id:device,name:'洗衣机 本地验证'});

const history = Date.parse('2026-10-01T10:00:00+08:00');
const readings = [0,10000,200000,210000].map((offset,i)=>({
  device_id:device,timestamp:history+offset,session_id:i===3?'second':'first',estimated_power_w:1000,quality:'reference',
}));
await call('/import','POST',{readings});
const historical = await call('/pilot?date=2026-10-01');
assert.ok(Math.abs(historical.stats.kwh-1000*10/3600000)<1e-10);
assert.equal(historical.stats.reference,true);
assert.equal(historical.stats.covered_seconds,10);
assert.equal(historical.stats.missing_seconds,86390);
assert.equal(new Set(historical.chart.points.map(p=>p.segment)).size,3);
assert.equal(historical.collecting,false);

const present = Date.now()-6000;
const data = {
  device_id:device, profile:'adc-shape-v1|socket128|client|192.168.1.2|8266|6400|128',
  readings:[{device_id:device,timestamp:present,session_id:'current',power_w:320,quality:'calibrated'}],windows:[],
};
assert.equal((await call('/ingest','POST',data,200,key)).inserted,1);
assert.equal((await call('/ingest','POST',data,200,key)).duplicates,1);
assert.equal((await call('/pilot?live=1')).state_source,'power_fallback');
const second = 'washer-second-'+suffix;
await call('/pilot/binding','PUT',{device_id:second,name:'第二台洗衣机'});
assert.equal((await call('/pilot?live=1&device='+second)).binding.device_id,second);
assert.deepEqual((await call('/pilot?live=1&device='+second)).devices.map(x=>[x.device_id,x.state]),[
  [device,'running'],[second,'unknown'],
]);
await call('/pilot/cycle','POST',{action:'create',device_id:second,started_at:history,ended_at:history+90000});
const id = 'cycle-'+suffix;
const started = {event_type:'cycle_started',cycle_id:id,occurred_at_ms:present,started_at_ms:present-2000};
const finished = {...started,event_type:'cycle_suspected_finished',occurred_at_ms:present+3000,ended_at_ms:present+2000};
const snapshot = {device_id:device,reported_at_ms:present+3000,status:{
  state:'running',connection:'receiving',state_at_ms:present,collected_at_ms:present,
  uploaded_at_ms:present+1000,pending:5,mode:'socket-wifi',relay:'unknown',
},events:[finished]};
await call('/pilot/sync','POST',{...snapshot,device_id:'unbound-'+suffix},401,key);
assert.equal((await call('/pilot/sync','POST',snapshot,200,key)).accepted,1);
assert.equal((await call('/pilot/sync','POST',snapshot,200,key)).accepted,1);
await call('/pilot/sync','POST',{...snapshot,reported_at_ms:present+500,status:{...snapshot.status,uploaded_at_ms:null,pending:0},events:[started]},200,key);
let pilot = await call('/pilot?cycle='+id);
assert.equal(pilot.gateway_online,true);
assert.equal(pilot.state,'running');
assert.equal(pilot.state_source,'gateway_rule');
assert.equal(pilot.relay,'unknown');
assert.equal(pilot.diagnostic.pending,5);
assert.equal(pilot.cycle.outcome,'suspected_finished');

await call('/pilot/cycle','POST',{action:'program',device_id:device,cycle_id:id,program:'quick'});
await call('/pilot/cycle','POST',{action:'phase',device_id:device,cycle_id:id,timestamp:present,phase:'spin'});
await call('/pilot/cycle','POST',{action:'phase',device_id:device,cycle_id:id,timestamp:present-5000,phase:'wash'},400);
pilot = await call('/pilot?cycle='+id);
assert.equal(pilot.cycle.program,'quick');
assert.equal(pilot.cycle.marks[0].phase,'spin');
await call('/pilot/sync','POST',{...snapshot,reported_at_ms:present+4000,status:{...snapshot.status,connection:'offline'},events:[]},200,key);
pilot = await call('/pilot?live=1');
assert.equal(pilot.gateway_online,true);
assert.equal(pilot.collecting,false);
assert.equal(pilot.state,'unknown');
assert.equal(pilot.offline,true);
assert.equal(pilot.stats,undefined);
await call('/pilot/cycle','POST',{action:'create',device_id:device,started_at:history,ended_at:history+90000});
await call('/pilot/binding','DELETE',{device_id:second});
const remaining=await call('/pilot?live=1&device='+second);
assert.equal(remaining.binding,null);
assert.deepEqual(remaining.devices.map(item=>item.device_id),[device]);
console.log('Pilot integration passed: privacy, backward-compatible ingest, missing intervals, deduplication, wash labels, gateway/collector separation.');
