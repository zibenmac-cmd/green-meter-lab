// Requires isolated local Wrangler with password login, never uses a remote URL.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
const run = promisify(execFile);
const base = 'http://127.0.0.1:8795';
const admin = readFileSync('.dev.vars','utf8').match(/^ADMIN_KEY=(.+)$/m)?.[1];
let cookie = '';
async function api(path, body, bearer) {
  const r = await fetch(base+'/api/'+path,{
    method: body?'POST':'GET', redirect:'error',
    headers:{Origin:base,'Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:cookie?{Cookie:cookie}:{})},
    body:body?JSON.stringify(body):undefined,
  });
  assert.equal(r.status,200,path);
  if(path==='auth/login') cookie = r.headers.get('set-cookie').split(';')[0];
  return r.json();
}
await api('auth/login',{key:admin});
const keys = {};
const physical='local-meter-sample';
const sims=['gml-sim-pc','gml-sim-washer-01','gml-sim-washer-02','gml-sim-washer-03'];
for (const device_id of [physical,...sims]) {
  keys[device_id]=(await api('collector/bind',{device_id})).key;
  const r=await fetch(base+'/api/pilot/binding',{method:'PUT',redirect:'error',headers:{Origin:base,Cookie:cookie,'Content-Type':'application/json'},
    body:JSON.stringify({device_id,name:device_id})});
  assert.equal(r.status,200);
}
const ts=Date.now()-1000;
await api('ingest',{device_id:physical,profile:'adc-shape-v1|socket128|client|192.168.1.2|8266|6400|128',
  readings:[{device_id:physical,session_id:crypto.randomUUID(),timestamp:ts,estimated_power_w:5,
    quality:'reference',source:'pi_socket128_NOT_identity_verified'}],windows:[]},keys[physical]);
const script=async (name,args)=> {
  await run(process.execPath,['scripts/'+name+'.mjs','--url',base,'--upload',...args],{
    timeout:50000,
    env:{GML_INGEST_KEY:keys[sims[0]],GML_KEYS_JSON:JSON.stringify(keys)},
  });
};
const report = id=>api('pilot?device='+id);
await script('pc-meter-simulator',['--mode','pc','--seconds','2']);
const pc=await report(sims[0]);
assert.equal(pc.data_source,'simulator');
assert.equal(pc.live.quality,'reference');
assert.equal(pc.relay,'unknown');
await script('pc-meter-simulator',['--mode','washer','--seconds','2']);
await script('laundry-polling-simulator',['--network-mode','pi-hotspot','--rounds','1']);
for(const id of sims.slice(1)){
  const r=await report(id);
  assert.equal(r.data_source,'simulator');
  assert.equal(r.live.quality,'reference');
  assert.equal(r.relay,'unknown');
  assert.equal(r.state,id===sims[1]?'standby':'running');
}
await script('laundry-polling-simulator',['--network-mode','socket-wifi','--dwell','4','--switch-gap','1','--rounds','1']);
const fixture=await report(physical);
assert.equal(fixture.data_source,'meter');
assert.equal(fixture.live.timestamp,ts);
assert.equal(fixture.live.power,5);
for(const id of sims.slice(1)) {
  const r=await report(id);
  assert.equal(r.data_source,'simulator');
  assert.match(r.live.session_id,/-r1$/);
}
console.log('单机、洗程、三机并发和轮询上传通过，原有设备读数未被覆盖。');
