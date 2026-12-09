import { authRoute, readEditors, saveEditors, sessionInfo, sha, type AuthEnv } from './auth';
import{collectorAuthorized,collectorDevice,connectCollector,bindCollector,listCollectorKeys,revokeCollectorKey,pairingCode,redeemCollector}from'./collector';
import{bindPilot,clearPilotCache,editCycle,readPilot,syncPilot,unbindPilot}from'./pilot';
import{checkOfflineAlerts,publicAlertConfig,readAlertConfig,saveAlertConfig,testAlertWebhook}from'./alerts';
import {publicAddressRedirect} from '../lib/public-address.mjs';
import{campusRoute}from'./campus';
import{scopeSQL}from'../lib/campus-v21.mjs';
import{CONFIG,dateRange,dayKey,validateConfig,validateRows,toCSV}from'../lib/energy-v2.mjs';
import{FEATURE_VERSION,realSocketProfile,validateCapture,train,predict,stateName,labelKey,features}from'../lib/learning-v2.mjs';
interface Env extends AuthEnv {ASSETS:Fetcher;APP_NAME:string}
type Row=ReturnType<typeof validateRows>[number];
const enc=new TextEncoder(),now=()=>Date.now();
function json(body:unknown,status=200,headers:Record<string,string>={}){return Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers}})}
async function body(req:Request){if(Number(req.headers.get('content-length')||0)>4000000)throw Error('提交最大 4 MB');const t=await req.text();if(enc.encode(t).length>4000000)throw Error('提交最大 4 MB');return JSON.parse(t)}
async function config(env:Env){const row=await env.DB.prepare("SELECT value FROM settings_v2 WHERE id='config'").first<{value:string}>();return row?{...CONFIG,...JSON.parse(row.value)}:CONFIG}
async function catalog(env:Env){return(await env.DB.prepare('SELECT * FROM appliances_v2 ORDER BY created_at').all()).results}
async function setting(env:Env,id:string,value:unknown){await env.DB.prepare('INSERT INTO settings_v2(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').bind(id,JSON.stringify(value)).run()}
async function captureList(env:Env){const rows=(await env.DB.prepare('SELECT payload,excluded FROM captures_v2 ORDER BY created_at DESC LIMIT 300').all<{payload:string;excluded:number}>()).results;return rows.map(x=>({...JSON.parse(x.payload),excluded:!!x.excluded}))}
async function currentModel(env:Env,profile:string){const raw=await env.DB.prepare('SELECT payload FROM models_v2 WHERE profile=? ORDER BY created_at DESC LIMIT 1').bind(profile).first<{payload:string}>();if(!raw)return null;const m=JSON.parse(raw.payload);if(!m.validation?.passed)return null;const active=(await captureList(env)).filter(c=>c.profile===profile&&!c.excluded),groups=new Map<string,any[]>();for(const c of active){const k=labelKey(c.label);groups.set(k,[...(groups.get(k)||[]),c])}const ids=[...groups.values()].filter(v=>v.length>=3).flat().map(c=>c.id).sort(),expected=[...(m.validation.captureIDs||[])].sort();return JSON.stringify(ids)===JSON.stringify(expected)?m:null}
async function live(env:Env,scope?:URLSearchParams){const rows=(await env.DB.prepare(`SELECT payload,received_at FROM (SELECT *,CAST(json_extract(payload,'$.timestamp')AS INTEGER)AS timestamp FROM live_v2)r ${scope?'WHERE '+scopeSQL(scope,'r'):''} ORDER BY received_at DESC`).all<{payload:string;received_at:number}>()).results;return rows.map(r=>({...JSON.parse(r.payload),received_at:r.received_at}))}
async function importRows(env:Env,input:unknown){const rows=validateRows(input);if(rows.length>10000)throw Error('最多导入 10000 条，请分批');const known=new Set((await catalog(env)).map(a=>a.id));for(const r of rows)if(r.appliance_id&&!known.has(r.appliance_id))throw Error('记录中的电器尚未登记，请先新增电器并选择相同编号');let inserted=0;for(let j=0;j<rows.length;j+=100){const result=await env.DB.batch(rows.slice(j,j+100).map(r=>env.DB.prepare('INSERT INTO readings_v2(device_id,timestamp,session_id,power,energy,quality,appliance_id,state,state_source)VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(device_id,timestamp) DO NOTHING').bind(r.device_id,r.timestamp,r.session_id,r.power,r.energy,r.quality,r.appliance_id,r.state,r.state_source)));inserted+=result.reduce((s,r)=>s+(r.meta.changes||0),0)}return{inserted,duplicates:rows.length-inserted}}
function cte(start:number,end:number,filter="1=1"){return `WITH ordered AS(SELECT *,LAG(timestamp) OVER w AS prev,LAG(session_id) OVER w AS prev_session,LAG(power) OVER w AS pp,LAG(energy) OVER w AS pe,LAG(quality) OVER w AS pq,LAG(appliance_id) OVER w AS aid,LAG(state) OVER w AS ps FROM readings_v2 WHERE timestamp>=${start-60000} AND timestamp<=${end+60000} WINDOW w AS(PARTITION BY device_id ORDER BY timestamp)),spans AS(SELECT *,MAX(prev,${start}) AS s,MIN(timestamp,${end}) AS e,CASE WHEN energy IS NOT NULL AND pe IS NOT NULL THEN (energy-pe)/(timestamp-prev) ELSE (CASE WHEN appliance_id IS aid AND state=ps THEN(power+pp)*0.5 ELSE pp END)/3600000000 END AS density FROM ordered WHERE prev IS NOT NULL AND timestamp>prev AND timestamp-prev<=60000 AND session_id=prev_session AND quality=pq AND(energy IS NULL OR pe IS NULL OR energy>=pe) AND prev<${end} AND timestamp>${start} AND (${filter})),split AS(SELECT *,MIN(e,(CAST((s+28800000)/86400000 AS INTEGER)+1)*86400000-28800000) AS edge FROM spans),segments AS(SELECT device_id,prev,timestamp,aid,ps,pq,power,pp,s AS a,edge AS b,density FROM split WHERE edge>s UNION ALL SELECT device_id,prev,timestamp,aid,ps,pq,power,pp,edge AS a,e AS b,density FROM split WHERE e>edge)`}
async function analytics(req:Request,env:Env){const p=new URL(req.url).searchParams,{start,end}=dateRange(p.get('from')||'',p.get('to')||''),cfg=await config(env),sql=cte(start,end,scopeSQL(p,'ordered',true)),bucket=Math.max(60000,Math.ceil((end-start)/60000000)*60000);const[daily,apps,series,quality,appliances,latest,locations]=await Promise.all([
 env.DB.prepare(sql+" SELECT date(a/1000,'unixepoch','+8 hours') AS date,SUM((b-a)*density) AS kwh,SUM((b-a)/1000.0) AS seconds,SUM(CASE WHEN pq='reference' THEN(b-a)*density ELSE 0 END)AS reference_kwh FROM segments GROUP BY date ORDER BY date").all(),
 env.DB.prepare(sql+` SELECT COALESCE(aid,'unknown')AS id,SUM((b-a)*density)AS kwh,SUM((b-a)/1000.0)AS covered_seconds,SUM(CASE WHEN ps='running' THEN(b-a)/1000.0 ELSE 0 END)AS running_seconds,SUM(CASE WHEN pp>=${cfg.threshold} THEN(b-a)/1000.0 ELSE 0 END)AS high_seconds,SUM(CASE WHEN ps='unknown' THEN(b-a)/1000.0 ELSE 0 END)AS unknown_seconds,SUM(CASE WHEN ps IN('off','standby') THEN(b-a)*density ELSE 0 END)AS standby_kwh,SUM(CASE WHEN pq='reference' THEN(b-a)/1000.0 ELSE 0 END)AS reference_seconds,MAX(pp)AS peak FROM segments GROUP BY aid`).all(),
 env.DB.prepare(`SELECT CAST(timestamp/${bucket} AS INTEGER)*${bucket} AS timestamp,AVG(power)AS power,MAX(power)AS peak FROM readings_v2 r WHERE timestamp>=? AND timestamp<? AND (${scopeSQL(p,'r')}) GROUP BY CAST(timestamp/${bucket} AS INTEGER) ORDER BY timestamp`).bind(start,end).all(),
 env.DB.prepare(sql+` SELECT COUNT(*) AS records,SUM(CASE WHEN timestamp-prev>60000 OR session_id!=prev_session OR quality!=pq THEN 1 ELSE 0 END)AS gaps,SUM(CASE WHEN energy<pe THEN 1 ELSE 0 END)AS resets FROM ordered WHERE timestamp>=${start} AND timestamp<${end} AND (${scopeSQL(p)})`).first(),catalog(env),live(env,p),env.DB.prepare(sql+" SELECT rr.id,printf('第 %d 层',rr.number)AS name,SUM((seg.b-seg.a)*seg.density)AS kwh,SUM((seg.b-seg.a)/1000.0)AS seconds FROM segments seg JOIN placements_v21 p ON p.device_id=seg.device_id AND p.valid_from<=seg.prev AND COALESCE(p.valid_to,9223372036854775807)>=seg.timestamp JOIN floors_v21 rr ON rr.id=p.floor_id GROUP BY rr.id ORDER BY kwh DESC").all()]);
 const names=new Map(appliances.map(a=>[a.id,a])),list=apps.results.map((a:any)=>({...a,...(names.get(a.id)||{name:'未标记电器',rated_power:0})})),days=daily.results as any[];return json({daily:days,appliances:list,kwh:days.reduce((s,d)=>s+d.kwh,0),reference_kwh:days.reduce((s,d)=>s+d.reference_kwh,0),covered_seconds:days.reduce((s,d)=>s+d.seconds,0),peak:Math.max(0,...list.map((a:any)=>a.peak)),...quality,series:series.results,locations:locations.results,live:latest,config:cfg})}
async function ingest(req:Request,env:Env){const input=await body(req),raw=input.readings;if(!Array.isArray(raw)||raw.length>120)throw Error('网关每批最多 120 秒摘要');const device=input.device_id;if(typeof device!=='string'||raw.some((r:any)=>r.device_id!==device))throw Error('网关设备编号不一致');if(!await collectorAuthorized(env,req.headers.get('authorization')||'',device))return json({error:'采集密钥无效或不属于此设备'},401);const rows=validateRows(raw),signal=input.windows||[],profile=String(input.profile||'');if(!realSocketProfile(profile))throw Error('网关需使用真实插座协议，不能把回环测试当作实测');if(signal.length>120||signal.some((w:any)=>!Array.isArray(w.values)||w.values.length!==12||w.values.some((x:any)=>!Number.isFinite(x))||w.frames<4||!Number.isFinite(Date.parse(w.time))||Date.parse(w.time)>now()+60000))throw Error('特征窗口无效');for(const w of signal){features(w.voltagePreviewADC,w.currentPreviewADC);if(!rows.some((r:any)=>Math.abs(r.timestamp-Date.parse(w.time))<1000))throw Error('波形窗口必须对应本批功率记录')}
 const old=await env.DB.prepare('SELECT payload FROM live_v2 WHERE device_id=?').bind(device).first<{payload:string}>(),previous=old?JSON.parse(old.payload):null,isFloor=!!await env.DB.prepare("SELECT id FROM devices_v21 WHERE id=? AND kind='floor'").bind(device).first(),model=!isFloor&&profile?await currentModel(env,profile):null;let streak=previous?.profile===profile?previous.streak||0:0,candidate=previous?.candidate||'',lastTime=previous?.signal?.time?Date.parse(previous.signal.time):0,match:any=null;
 for(const w of [...signal].sort((a:any,b:any)=>Date.parse(a.time)-Date.parse(b.time))){const t=Date.parse(w.time);if(t<=lastTime)continue;if(t-lastTime>2100)streak=0;const result=model?predict(model,w.values):null;if(result?.key){streak=result.key===candidate?streak+1:1;candidate=result.key;match=streak>=3?result:null;}else{streak=0;candidate='';match=result}const r=rows.find((r:any)=>Math.abs(r.timestamp-t)<1000);if(r&&r.state_source!=='manual'&&match?.key){r.appliance_id=match.applianceID||null;r.state=match.stateCode;r.state_source='learned';}lastTime=t;}
 const result=await importRows(env,rows.map((r:any)=>({...r,energy:undefined,power_w:r.quality==='calibrated'?r.power:undefined,estimated_power_w:r.quality==='reference'?r.power:undefined,energy_kwh:r.quality==='calibrated'?r.energy:undefined,estimated_energy_kwh:r.quality==='reference'?r.energy:undefined})));const last=rows.at(-1);if(last&&(!previous||last.timestamp>=previous.timestamp)){const window=signal.at(-1)||null;await env.DB.prepare('INSERT INTO live_v2(device_id,payload,received_at)VALUES(?,?,?) ON CONFLICT(device_id)DO UPDATE SET payload=excluded.payload,received_at=excluded.received_at').bind(device,JSON.stringify({...last,signal:window,profile,match,streak,candidate,protocol:'socket128',sample_rate_configured:input.sample_rate_configured||6400}),now()).run()}
 const jobs=(await env.DB.prepare("SELECT * FROM capture_jobs_v2 WHERE status='capturing' AND profile=? AND ends_at>=?").bind(profile,now()-30000).all()).results as any[];for(const job of jobs){const windows=signal.filter((w:any)=>Date.parse(w.time)>job.started_at&&Date.parse(w.time)<=job.ends_at);if(windows.length)await env.DB.batch(windows.map((w:any)=>env.DB.prepare('INSERT INTO capture_windows_v2(job_id,timestamp,payload)VALUES(?,?,?)ON CONFLICT(job_id,timestamp)DO NOTHING').bind(job.id,Date.parse(w.time),JSON.stringify(w))))}clearPilotCache(device);return json(result)}
async function learning(env:Env){const devices=await live(env),captures=await captureList(env),profile=devices[0]?.profile||captures.find(c=>!c.excluded)?.profile||'',jobs=(await env.DB.prepare("SELECT * FROM capture_jobs_v2 WHERE status='capturing' ORDER BY started_at DESC").all()).results as any[];for(const job of jobs){if(now()<job.ends_at+12000)continue;const windows=(await env.DB.prepare('SELECT payload FROM capture_windows_v2 WHERE job_id=? ORDER BY timestamp').bind(job.id).all<{payload:string}>()).results.map(x=>JSON.parse(x.payload));try{const appliance=await env.DB.prepare('SELECT * FROM appliances_v2 WHERE id=?').bind(job.appliance_id).first<any>();const capture={id:job.id,label:{applianceID:appliance.id,applianceName:appliance.name,state:job.state},profile:job.profile,source:'device_user_label',featureVersion:FEATURE_VERSION,startedAt:new Date(job.started_at).toISOString(),endedAt:new Date(job.ends_at).toISOString(),windows};validateCapture(capture);await env.DB.batch([env.DB.prepare('INSERT INTO captures_v2(id,profile,payload,created_at)VALUES(?,?,?,?)ON CONFLICT(id)DO NOTHING').bind(capture.id,job.profile,JSON.stringify(capture),now()),env.DB.prepare("UPDATE capture_jobs_v2 SET status='saved' WHERE id=?").bind(job.id)]);captures.unshift(capture);}catch{await env.DB.prepare("UPDATE capture_jobs_v2 SET status='incomplete' WHERE id=?").bind(job.id).run()}}
 const current=(await env.DB.prepare('SELECT * FROM capture_jobs_v2 ORDER BY started_at DESC LIMIT 1').first())as any;const model=profile?await currentModel(env,profile):null;return json({appliances:await catalog(env),captures,model,job:current,live:devices[0]||null,profile})}
export default{async fetch(req:Request,env:Env,ctx?:ExecutionContext):Promise<Response>{const u=new URL(req.url),path=u.pathname;const redirect=publicAddressRedirect(req);if(redirect)return redirect;if(!path.startsWith('/api/'))return env.ASSETS.fetch(req);try{
 if(path==='/api/health')return json({ok:true,version:'2.4.0',storage:'Cloudflare D1',privateData:true});
 if(req.method!=='GET'&&!['/api/ingest','/api/pilot/sync'].includes(path)&&req.headers.get('origin')!==u.origin)return json({error:'请求来源无效'},403);
 if(path.startsWith('/api/auth/')){
   const result=await authRoute(req,env,path,()=>body(req));
   return result??json({error:'登录入口不存在'},404);
 }
 if(path==='/api/collector/connect'&&req.method==='POST'){const result=await connectCollector(env,req.headers.get('authorization')||'',await body(req));return result?json(result):json({error:'需要重新绑定此设备'},401)}
 if(path==='/api/collector/redeem'&&req.method==='POST'){const result=await redeemCollector(env,await body(req));return result?json(result):json({error:'接入链接已过期或已使用，请在网站重新点击接入'},401)}
 if(path==='/api/ingest'&&req.method==='POST')return await ingest(req,env);
 if(path==='/api/pilot/sync'&&req.method==='POST'){
   const input=await body(req),device=collectorDevice(input.device_id);
   if(!await collectorAuthorized(env,req.headers.get('authorization')||'',device))return json({error:'采集密钥无效或不属于此设备'},401);
   return json(await syncPilot(env.DB,device,input));
 }
 if(path==='/api/pilot'&&req.method==='GET'){
   const viewer=await sessionInfo(req,env);
   const role=viewer.role??'public';
   if(role==='public'){
     const edgeCache=typeof caches!=='undefined'?(caches as unknown as {default?:Cache}).default:undefined;
     const cacheKey=new Request(u.origin+u.pathname+(u.search||''),{method:'GET'});
     if(edgeCache){
       const hit=await edgeCache.match(cacheKey);
       if(hit)return hit;
     }
     const data=await readPilot(env.DB,u.searchParams,{role:'public',email:null});
     const isLive=u.searchParams.get('live')==='1';
     const reqDate=u.searchParams.get('date');
     const isPast=Boolean(reqDate&&reqDate<dayKey(now()));
     const sMaxAge=isLive?10:isPast?600:30;
     const maxAge=isLive?5:isPast?300:15;
     const res=json(data,200,{'Cache-Control':`public, max-age=${maxAge}, s-maxage=${sMaxAge}`});
     if(edgeCache){
       const put=edgeCache.put(cacheKey,res.clone());
       if(ctx?.waitUntil)ctx.waitUntil(put);else await put;
     }
     return res;
   }
   return json(await readPilot(env.DB,u.searchParams,{role,email:viewer.email}));
 }
 const session=await sessionInfo(req,env);
 if(!session.authenticated)return json({error:'请先登录以访问真实数据'},401);
 const isOwner=session.role==='owner';
 if(path==='/api/pilot/binding'&&['PUT','DELETE'].includes(req.method)){
   if(!isOwner)return json({error:'仅主管理员可修改洗衣机绑定'},403);
   const input=await body(req);
   return json(req.method==='PUT'?await bindPilot(env.DB,input):await unbindPilot(env.DB,input.device_id));
 }
 if(path==='/api/pilot/alerts'||path==='/api/pilot/alerts/test'){
   if(!isOwner)return json({error:'仅主管理员可管理掉线提醒'},403);
   if(path.endsWith('/test')&&req.method==='POST')return json(await testAlertWebhook(env.DB,await body(req)));
   if(path==='/api/pilot/alerts'&&req.method==='GET')return json(publicAlertConfig(await readAlertConfig(env.DB)));
   if(path==='/api/pilot/alerts'&&req.method==='PUT')return json(publicAlertConfig(await saveAlertConfig(env.DB,await body(req))));
 }
 if(path==='/api/pilot/members'){
   if(!isOwner)return json({error:'仅主管理员可管理协作成员'},403);
   if(req.method==='GET')return json({editors:await readEditors(env.DB)});
   if(req.method==='PUT')return json({editors:await saveEditors(env.DB,(await body(req)).editors)});
 }
 if(path==='/api/pilot/cycle'&&req.method==='POST')return json(await editCycle(env.DB,await body(req),session.email));
 if(path==='/api/collector/bind'&&req.method==='POST'){if(!isOwner)return json({error:'仅主管理员可生成采集密钥'},403);return json(await bindCollector(env,await body(req)));}
 if(path==='/api/collector/keys'&&req.method==='GET'){if(!isOwner)return json({error:'仅主管理员可查看采集密钥'},403);return json(await listCollectorKeys(env));}
 if(path==='/api/collector/keys'&&req.method==='DELETE'){if(!isOwner)return json({error:'仅主管理员可吊销采集密钥'},403);return json(await revokeCollectorKey(env,await body(req)));}
 if(path==='/api/collector/pairing'&&req.method==='POST'){if(!isOwner)return json({error:'仅主管理员可创建配对链接'},403);return json(await pairingCode(env,await body(req)));}
 if(path.startsWith('/api/campus'))return json(await campusRoute(req,env,()=>body(req),cte,await config(env)));
 if(path==='/api/config'){if(req.method==='GET')return json(await config(env));if(req.method==='PUT'){if(!isOwner)return json({error:'仅主管理员可修改统计参数'},403);const c=validateConfig(await body(req));await setting(env,'config',c);return json(c)}}
 if(path==='/api/analytics'&&req.method==='GET')return await analytics(req,env);
 if(path==='/api/live'&&req.method==='GET'){const devices=await live(env,u.searchParams),device=u.searchParams.get('device')||devices[0]?.device_id||'meter-01';return json({devices,recent:(await env.DB.prepare('SELECT device_id,timestamp,power AS power_w,session_id,quality FROM readings_v2 WHERE device_id=? ORDER BY timestamp DESC LIMIT 180').bind(device).all()).results.reverse().filter((r:any)=>r.session_id===devices.find(d=>d.device_id===device)?.session_id).map((r:any)=>({...r,timestamp:new Date(r.timestamp).toISOString()}))})};
 if(path==='/api/appliances'){if(req.method==='GET')return json(await catalog(env));if(req.method==='POST'){const b=await body(req);if(typeof b.name!=='string'||!b.name.trim()||b.name.length>32||!Number.isFinite(b.rated_power)||b.rated_power<0||b.rated_power>100000)throw Error('电器名称或铭牌功率无效');const a={id:crypto.randomUUID(),name:b.name.trim(),rated_power:b.rated_power,created_at:new Date().toISOString()};await env.DB.prepare('INSERT INTO appliances_v2(id,name,rated_power,created_at)VALUES(?,?,?,?)').bind(a.id,a.name,a.rated_power,a.created_at).run();return json(a)}}
 if(path==='/api/import'&&req.method==='POST')return json(await importRows(env,(await body(req)).readings));
 if(path==='/api/export'&&req.method==='GET'){const{start,end}=dateRange(u.searchParams.get('from')||'',u.searchParams.get('to')||''),rows=(await env.DB.prepare(`SELECT * FROM readings_v2 r WHERE timestamp>=? AND timestamp<? AND (${scopeSQL(u.searchParams,'r')}) ORDER BY timestamp LIMIT 100001`).bind(start,end).all()).results;if(rows.length>100000)throw Error('导出最多 10 万行，请缩小日期范围');return new Response(toCSV(rows),{headers:{'Content-Type':'text/csv;charset=utf-8','Content-Disposition':'attachment; filename="green-meter-records.csv"','Cache-Control':'no-store'}})}
 if(path==='/api/key'){if(!isOwner)return json({error:'仅主管理员可管理通用密钥'},403);if(req.method==='GET')return json({configured:!!await env.DB.prepare("SELECT id FROM settings_v2 WHERE id='ingest_key_hash'").first()});if(req.method==='POST'){const key='gml_'+crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','');await setting(env,'ingest_key_hash',await sha(key));return json({key})}}
 if(path==='/api/learning'&&req.method==='GET')return await learning(env);
 if(path==='/api/learning/start'&&req.method==='POST'){const b=await body(req),devices=await live(env),d=devices.find(x=>x.device_id===(b.device_id||'meter-01')),a=await env.DB.prepare('SELECT id FROM appliances_v2 WHERE id=?').bind(b.appliance_id).first();if(await env.DB.prepare("SELECT id FROM devices_v21 WHERE id=? AND kind='floor'").bind(b.device_id||'meter-01').first())throw Error('楼层总表包含混合负载，请使用单电器插座采集学习样本');if(!a||!['off','standby','running'].includes(b.state))throw Error('请先新增电器并选择实际状态');if(!d?.signal||now()-Date.parse(d.signal.time)>30000||!realSocketProfile(d.profile))throw Error('尚未接收到实时插座波形；请连接本机采集程序后再试');if(await env.DB.prepare("SELECT id FROM capture_jobs_v2 WHERE status='capturing' AND ends_at>? LIMIT 1").bind(now()-12000).first())throw Error('已有一段正在采集，请等待或取消');const job={id:crypto.randomUUID(),started_at:now(),ends_at:now()+20500,profile:d.profile};await env.DB.prepare('INSERT INTO capture_jobs_v2(id,appliance_id,state,started_at,ends_at,profile)VALUES(?,?,?,?,?,?)').bind(job.id,b.appliance_id,b.state,job.started_at,job.ends_at,job.profile).run();return json(job)}
 if(path==='/api/learning/cancel'&&req.method==='POST'){await env.DB.prepare("UPDATE capture_jobs_v2 SET status='cancelled' WHERE status='capturing'").run();return json({ok:true})}
 if(path==='/api/learning/import'&&req.method==='POST'){const b=await body(req);if(!Array.isArray(b.captures)||!b.captures.length||b.captures.length>100)throw Error('每次导入 1–100 段 Mac 学习样本');const captures=b.captures.map(validateCapture);for(const c of captures){await env.DB.batch([env.DB.prepare('INSERT INTO appliances_v2(id,name,rated_power,created_at)VALUES(?,?,0,?)ON CONFLICT(id)DO NOTHING').bind(c.label.applianceID,c.label.applianceName,new Date().toISOString()),env.DB.prepare('INSERT INTO captures_v2(id,profile,payload,created_at)VALUES(?,?,?,?)ON CONFLICT(id)DO NOTHING').bind(c.id,c.profile,JSON.stringify(c),Date.parse(c.endedAt))])}return json({imported:captures.length,modelsRebuilt:false})}
 if(path==='/api/learning/review'&&req.method==='POST'){const b=await body(req);if(typeof b.id!=='string'||typeof b.excluded!=='boolean')throw Error('无效复核请求');await env.DB.prepare('UPDATE captures_v2 SET excluded=? WHERE id=?').bind(b.excluded?1:0,b.id).run();return json({ok:true})}
 if(path==='/api/learning/train'&&req.method==='POST'){const b=await body(req),captures=await captureList(env),profile=String(b.profile||'');const m=train(captures,profile);await env.DB.prepare('INSERT INTO models_v2(id,profile,payload,created_at)VALUES(?,?,?,?)').bind(m.id,profile,JSON.stringify(m),now()).run();return json(m)}
 if(path==='/api/learning/export'&&req.method==='GET')return json({feature_version:FEATURE_VERSION,captures:await captureList(env),notes:'人工标注的独立采集段；不包含网关密钥，不代表计量标定'});
 return json({error:'接口不存在'},404);
 }catch(e){return json({error:e instanceof Error?e.message:'处理失败，请稍后重试'},400)}},
 async scheduled(_controller: ScheduledController, env: Env) { await checkOfflineAlerts(env.DB); }
};
