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
 const device=collectorDevice(input?.device_id);
 await register(env,device);
 let note:string|null=null;
 if(input?.note!=null&&input.note!==''){
  if(typeof input.note!=='string')throw Error('密钥备注格式无效');
  const trimmed=input.note.trim();
  if(trimmed.length>60)throw Error('密钥备注最多 60 个字符');
  note=trimmed||null;
 }
 const replaceExisting=Boolean(input?.replace_existing);
 const key='gml_'+random(),digest=await hash(key),now=Date.now();
 const key_hint='gml_'+key.slice(4,10)+'…'+key.slice(-4);
 const insertStmt=env.DB.prepare('INSERT INTO settings_v2(id,value)VALUES(?,?)').bind('collector:'+digest,JSON.stringify({device_id:device,created_at:now,scope:'upload_only',key_hint,note}));
 let revoked_previous=0;
 if(replaceExisting){
  const existing=(await env.DB.prepare("SELECT id, value FROM settings_v2 WHERE id >= 'collector:' AND id < 'collector;'").all<{id:string;value:string}>()).results;
  const deletes=existing.filter(row=>{
   try{return JSON.parse(row.value)?.device_id===device;}catch{return false;}
  }).map(row=>env.DB.prepare('DELETE FROM settings_v2 WHERE id=?').bind(row.id));
  const results=await env.DB.batch([...deletes,insertStmt]);
  revoked_previous=results.slice(0,deletes.length).reduce((s,r)=>s+(r.meta.changes||0),0);
 }else{
  await insertStmt.run();
 }
 return {id:digest,key,device_id:device,key_hint,note,created_at:now,scope:'upload_only',revoked_previous};
}
export async function listCollectorKeys(env:Store){
 const [keyRows,legacyRow,deviceRows,liveRows,gwRows,pilotRows]=await Promise.all([
  env.DB.prepare("SELECT id, value FROM settings_v2 WHERE id >= 'collector:' AND id < 'collector;'").all<{id:string;value:string}>(),
  env.DB.prepare("SELECT id FROM settings_v2 WHERE id = 'ingest_key_hash'").first<{id:string}>(),
  env.DB.prepare('SELECT id, name FROM devices_v21').all<{id:string;name:string}>(),
  env.DB.prepare('SELECT device_id, received_at FROM live_v2').all<{device_id:string;received_at:number}>(),
  env.DB.prepare('SELECT device_id, received_at FROM pilot_gateway_status').all<{device_id:string;received_at:number}>(),
  env.DB.prepare("SELECT id, value FROM settings_v2 WHERE id IN ('washer_pilots', 'washer_pilot')").all<{id:string;value:string}>(),
 ]);
 const pilotMap=new Map<string,string>();
 const pilotsRow=pilotRows.results.find(r=>r.id==='washer_pilots');
 let parsedPilots:unknown=null;
 if(pilotsRow){try{parsedPilots=JSON.parse(pilotsRow.value);}catch{parsedPilots=null;}}
 if(Array.isArray(parsedPilots)){
  for(const item of parsedPilots){
   if(item&&typeof item.device_id==='string'){
    pilotMap.set(item.device_id,typeof item.name==='string'?item.name:item.device_id);
   }
  }
 }else{
  const legacyPilot=pilotRows.results.find(r=>r.id==='washer_pilot');
  if(legacyPilot){
   try{
    const item=JSON.parse(legacyPilot.value);
    if(item&&typeof item.device_id==='string'){
     pilotMap.set(item.device_id,typeof item.name==='string'?item.name:item.device_id);
    }
   }catch{}
  }
 }
 const deviceMap=new Map(deviceRows.results.map(d=>[d.id,d.name]));
 const liveMap=new Map(liveRows.results.map(l=>[l.device_id,l.received_at]));
 const gwMap=new Map(gwRows.results.map(g=>[g.device_id,g.received_at]));
 const now=Date.now();
 const keys=keyRows.results.map(row=>{
  const digest=row.id.slice('collector:'.length);
  let parsed:any={};
  try{parsed=JSON.parse(row.value)||{};}catch{parsed={};}
  const device_id=typeof parsed.device_id==='string'?parsed.device_id:'';
  const liveAt=liveMap.get(device_id)??null;
  const gwAt=gwMap.get(device_id)??null;
  const last_upload_at=liveAt!==null&&gwAt!==null?Math.max(liveAt,gwAt):(liveAt??gwAt);
  return {
   id:digest,
   device_id,
   device_name:pilotMap.get(device_id)??deviceMap.get(device_id)??null,
   pilot_bound:pilotMap.has(device_id),
   created_at:typeof parsed.created_at==='number'?parsed.created_at:null,
   key_hint:typeof parsed.key_hint==='string'&&parsed.key_hint?parsed.key_hint:`历史密钥 #${digest.slice(0,8)}`,
   note:typeof parsed.note==='string'&&parsed.note?parsed.note:null,
   scope:typeof parsed.scope==='string'?parsed.scope:'upload_only',
   last_upload_at,
   gateway_online:last_upload_at!==null&&now-last_upload_at<90_000,
  };
 });
 keys.sort((a,b)=>(b.created_at??0)-(a.created_at??0)||a.device_id.localeCompare(b.device_id));
 return {keys,legacy_key_configured:Boolean(legacyRow)};
}
export async function revokeCollectorKey(env:Store,input:any){
 if(input?.legacy===true){
  const res=await env.DB.prepare("DELETE FROM settings_v2 WHERE id = 'ingest_key_hash'").run();
  return {ok:true,revoked:res.meta.changes||0};
 }
 if(typeof input?.id==='string'){
  if(!/^[a-f0-9]{64}$/.test(input.id))throw Error('密钥标识无效');
  const res=await env.DB.prepare('DELETE FROM settings_v2 WHERE id = ?').bind('collector:'+input.id).run();
  return {ok:true,revoked:res.meta.changes||0};
 }
 if(typeof input?.device_id==='string'){
  const device=collectorDevice(input.device_id);
  const rows=(await env.DB.prepare("SELECT id, value FROM settings_v2 WHERE id >= 'collector:' AND id < 'collector;'").all<{id:string;value:string}>()).results;
  const deletes=rows.filter(row=>{
   try{return JSON.parse(row.value)?.device_id===device;}catch{return false;}
  }).map(row=>env.DB.prepare('DELETE FROM settings_v2 WHERE id = ?').bind(row.id));
  if(!deletes.length)return {ok:true,revoked:0};
  const results=await env.DB.batch(deletes);
  return {ok:true,revoked:results.reduce((s,r)=>s+(r.meta.changes||0),0)};
 }
 throw Error('请指定要吊销的密钥或设备编号');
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
