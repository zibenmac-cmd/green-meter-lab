// Local Miniflare only; never send synthetic readings to production.
import assert from 'node:assert/strict';import fs from 'node:fs';
import{features,FEATURE_VERSION}from'../../lib/learning-v2.mjs';
const base='http://127.0.0.1:8788',env=Object.fromEntries(fs.readFileSync('.dev.vars','utf8').trim().split('\n').filter(x=>x.includes('=')).map(x=>{const i=x.indexOf('=');return[x.slice(0,i),x.slice(i+1).replace(/^['"]|['"]$/g,'')]}));
const device='local-pair-'+crypto.randomUUID().slice(0,8);let cookie='',checks=0;
async function call(path,{data={},token,admin=false,status=200,origin=base}={}){const r=await fetch(base+'/api'+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{}),...(admin?{Cookie:cookie}:{})},body:JSON.stringify(data)});const result=await r.json();assert.equal(r.status,status,path);checks++;if(path==='/auth/login'&&r.ok)cookie=r.headers.get('set-cookie').split(';')[0];return result}
await call('/collector/bind',{data:{device_id:device},status:401});
await call('/auth/login',{data:{key:'incorrect'},status:401});await call('/auth/login',{data:{key:env.ADMIN_KEY}});
await call('/collector/bind',{data:{device_id:device},admin:true,origin:'https://untrusted.example',status:403});
const legacy=(await call('/key',{admin:true})).key;
const first=await call('/collector/bind',{admin:true,data:{device_id:device}});assert.match(first.key,/^gml_[a-f0-9]{64}$/);
await call('/collector/connect',{data:{device_id:device},token:first.key});
await call('/collector/connect',{data:{device_id:device+'-other'},token:first.key,status:401});
await call('/collector/connect',{data:{device_id:device},token:'gml_'+'0'.repeat(64),status:401});
await call('/collector/bind',{data:{device_id:device},token:first.key,status:401});
const second=await call('/collector/bind',{admin:true,data:{device_id:device}});assert.notEqual(first.key,second.key);
await call('/collector/connect',{data:{device_id:device},token:first.key});await call('/collector/connect',{data:{device_id:device},token:second.key});
await call('/collector/connect',{data:{device_id:device},token:legacy});
await call('/key',{admin:true});await call('/collector/connect',{data:{device_id:device},token:first.key});
const pair=await call('/collector/pairing',{admin:true,data:{device_id:device}}),code=new URL(pair.url).searchParams.get('code');
assert.match(pair.url,/^greenpowerlab:\/\/pair\?code=[a-f0-9]{64}$/);assert(pair.expires_at>Date.now()&&pair.expires_at<=Date.now()+120000);
const race=await Promise.all([1,2].map(async()=>{const r=await fetch(base+'/api/collector/redeem',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({code})});return r.status}));assert.deepEqual(race.sort(),[200,401]);checks++;
await call('/collector/redeem',{data:{code},status:401});await call('/collector/redeem',{data:{code:'bad'},status:401});
const t=Date.now()-10000,v=Array.from({length:128},(_,j)=>Math.round(160*Math.sin(2*Math.PI*j/128))),i=v.map(x=>Math.round(x*.2)),timestamp=new Date(t).toISOString();
const payload={device_id:device,profile:FEATURE_VERSION+'|socket128|client|192.168.1.2|8266|6400|128',readings:[{device_id:device,timestamp,session_id:'local-only',estimated_power_w:50,energy_kwh:null,quality:'reference'}],windows:[{time:timestamp,values:features(v,i),frames:50,voltagePreviewADC:v,currentPreviewADC:i}]};
assert.equal((await call('/ingest',{data:payload,token:first.key})).inserted,1);assert.equal((await call('/ingest',{data:payload,token:first.key})).duplicates,1);
await call('/ingest',{data:{...payload,device_id:device+'-other',readings:payload.readings.map(x=>({...x,device_id:device+'-other'}))},token:first.key,status:401});
const usbTime=new Date(t+2000).toISOString(),usbPayload={...payload,profile:payload.profile.replace('|client|','|usb|'),readings:payload.readings.map(r=>({...r,timestamp:usbTime})),windows:payload.windows.map(w=>({...w,time:usbTime}))};
assert.equal((await call('/ingest',{data:usbPayload,token:first.key})).inserted,1);
await call('/ingest',{data:{...usbPayload,profile:usbPayload.profile.replace('192.168.1.2','127.0.0.1')},token:first.key,status:400});

console.log(`PASS: ${checks} local API checks: admin/origin protection, scoped upload, legacy compatibility, repeated pairing preserves credentials, one-use atomic codes and duplicate-safe ingestion. No production measurements written.`);
