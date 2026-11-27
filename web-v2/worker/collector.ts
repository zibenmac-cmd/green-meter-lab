type Store={DB:D1Database};
const hash=async(s:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),x=>x.toString(16).padStart(2,'0')).join('');
const random=()=>Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,'0')).join('');
export function collectorDevice(value:unknown):string {
 if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)||value.toLowerCase().startsWith('demo-'))throw Error('设备编号无效');
 return value;
}
export async function collectorAuthorized(env:Store,bearer:string,device:string){
 if(!/^Bearer gml_[a-f0-9]{64}$/.test(bearer))return false;
 const digest=await hash(bearer.slice(7));
 const scoped=await env.DB.prepare('SELECT value FROM settings_v2 WHERE id=?').bind('collector:'+digest).first<{value:string}>();
 if(scoped)return JSON.parse(scoped.value).device_id===device;
 const legacy=await env.DB.prepare("SELECT value FROM settings_v2 WHERE id='ingest_key_hash'").first<{value:string}>();
 return !!legacy&&JSON.parse(legacy.value)===digest;
}
async function register(env:Store,device:string){
 const existing=await env.DB.prepare('SELECT kind FROM devices_v21 WHERE id=?').bind(device).first<{kind:string}>();
 if(existing?.kind==='floor')throw Error('此编号属于楼层总表，请使用单电器插座编号');
 await env.DB.prepare("INSERT INTO devices_v21(id,name,kind,created_at)VALUES(?,?,'appliance',?)ON CONFLICT(id)DO NOTHING").bind(device,'智能插座 '+device,Date.now()).run();
}
export async function connectCollector(env:Store,bearer:string,input:any){
 const device=collectorDevice(input.device_id);
 if(!await collectorAuthorized(env,bearer,device))return null;
 await register(env,device);return {ok:true,device_id:device,scope:'upload_only'};
}
export async function bindCollector(env:Store,input:any){
 const device=collectorDevice(input.device_id);await register(env,device);
 const key='gml_'+random();
 await env.DB.prepare('INSERT INTO settings_v2(id,value)VALUES(?,?)').bind('collector:'+await hash(key),JSON.stringify({device_id:device,created_at:Date.now(),scope:'upload_only'})).run();
 return {key,device_id:device,scope:'upload_only'};
}
export async function pairingCode(env:Store,input:any){
 const device=collectorDevice(input.device_id);const code=random(),expires=Date.now()+120000;
 await env.DB.prepare("DELETE FROM settings_v2 WHERE id LIKE 'pairing:%' AND CAST(json_extract(value,'$.expires_at')AS INTEGER)<?").bind(Date.now()).run();
 await env.DB.prepare('INSERT INTO settings_v2(id,value)VALUES(?,?)').bind('pairing:'+await hash(code),JSON.stringify({device_id:device,expires_at:expires})).run();
 return {url:'greenpowerlab://pair?code='+code,expires_at:expires};
}
export async function redeemCollector(env:Store,input:any){
 if(typeof input.code!=='string'||!/^[a-f0-9]{64}$/.test(input.code))return null;
 // DELETE RETURNING atomically consumes the code, including concurrent redeems.
 const row=await env.DB.prepare('DELETE FROM settings_v2 WHERE id=? RETURNING value').bind('pairing:'+await hash(input.code)).first<{value:string}>();
 if(!row)return null;const value=JSON.parse(row.value);
 if(value.expires_at<Date.now())return null;
 return bindCollector(env,{device_id:value.device_id});
}
