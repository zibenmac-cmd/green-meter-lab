import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

registerHooks({resolve(specifier, context, next) {
  if (context.parentURL?.includes('/worker/') && /^\.\/[a-z-]+$/.test(specifier)) {
    return next(specifier + '.ts', context);
  }
  return next(specifier, context);
}});
const { bindPilot, unbindPilot, readBindings, readPilot, editCycle, resolvePilotState } = await import('../../worker/pilot.ts');
const { checkOfflineAlerts, formatWebhookPayload, publicAlertConfig, readAlertConfig, saveAlertConfig, testAlertWebhook } =
  await import('../../worker/alerts.ts');

function createD1(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const file of ['0001_energy.sql','0002_campus.sql','0003_washer_pilot.sql','0004_pilot_audit.sql']) {
    sqlite.exec(readFileSync(new URL('../../migrations/'+file,import.meta.url),'utf8'));
  }
  const bind = (sql, args = []) => {
    const stmt = sqlite.prepare(sql);
    const exec = () => ({meta:{changes:Number(stmt.run(...args).changes)}});
    return {
      first: async () => stmt.get(...args) ?? null,
      all: async () => ({results:stmt.all(...args)}),
      run: async () => exec(),
      exec,
    };
  };
  return {sqlite, db:{
    prepare: sql => ({...bind(sql),bind:(...args)=>bind(sql,args)}),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const rows=statements.map(stmt=>stmt.exec());
        sqlite.exec('COMMIT');
        return rows;
      } catch(error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  }};
}

test('state fallback respects collection, explicit states and threshold boundaries', () => {
  const known = {state:'standby',state_at:123};
  assert.deepEqual(resolvePilotState(false,known,{power:800}),{state:'unknown',state_source:'unknown',state_at:null});
  assert.deepEqual(resolvePilotState(true,known,{power:800}),{state:'standby',state_source:'gateway_rule',state_at:123});
  assert.deepEqual(resolvePilotState(true,{state:'unknown'},{state:'off',power:800,timestamp:321}),
    {state:'off',state_source:'live_rule',state_at:321});
  for (const [power,state] of [[0,'off'],[1,'off'],[1.01,'standby'],[15,'standby'],[15.01,'running']]) {
    assert.deepEqual(resolvePilotState(true,null,{power,timestamp:321}),{state,state_source:'power_fallback',state_at:321});
  }
  assert.equal(resolvePilotState(true,null,{power:NaN}).state,'unknown');
});

test('legacy binding migrates, selection is isolated, renaming preserves time and removing keeps history', async t => {
  const {db,sqlite}=createD1(t);
  const now=Date.now();
  const legacy={device_id:'washer-01',name:'一号机',bound_at:now-60_000};
  const setting=sqlite.prepare('INSERT INTO settings_v2(id,value) VALUES(?,?)');
  setting.run('washer_pilot',JSON.stringify(legacy));
  assert.deepEqual(await readBindings(db),[legacy]);
  await bindPilot(db,{device_id:'washer-02',name:'二号机'});
  await bindPilot(db,{device_id:'washer-01',name:'一号机（洗衣房）'});
  const list=await readBindings(db);
  assert.equal(list.length,2);
  assert.equal(list[0].bound_at,legacy.bound_at);
  assert.equal(JSON.parse(sqlite.prepare("SELECT value FROM settings_v2 WHERE id='washer_pilot'").get().value).name,list[0].name);
  await editCycle(db,{device_id:'washer-02',action:'create',started_at:now-40000,ended_at:now-20000},'fixture@example.com');
  await assert.rejects(editCycle(db,{device_id:'undesignated',action:'create'}),/绑定/);
  sqlite.prepare('INSERT INTO live_v2(device_id,payload,received_at) VALUES(?,?,?)')
    .run('washer-02',JSON.stringify({timestamp:now,power:16,quality:'calibrated'}),now);
  sqlite.prepare("INSERT INTO pilot_wash_cycles(device_id,id,started_at,event_at,outcome,source) VALUES(?,?,?,?,'active','rule')")
    .run('washer-02','cycle-live',now-10000,now-10000);
  const report=await readPilot(db,new URLSearchParams({device:'washer-02',live:'1'}));
  assert.equal(report.binding.device_id,'washer-02');
  assert.equal(report.state,'running');
  assert.equal(report.active_cycle_started_at,now-10000);
  assert.deepEqual(report.devices.map(x=>[x.device_id,x.state,x.power]),[['washer-01','unknown',null],['washer-02','running',16]]);
  assert.equal((await readPilot(db,new URLSearchParams('device=missing&live=1'))).binding,null);
  assert.equal((await readPilot(db,new URLSearchParams('live=1'))).binding.device_id,'washer-01');
  await unbindPilot(db,'washer-01');
  assert.equal(JSON.parse(sqlite.prepare("SELECT value FROM settings_v2 WHERE id='washer_pilot'").get().value).device_id,'washer-02');
  await unbindPilot(db,'washer-02');
  assert.deepEqual(await readBindings(db),[]);
  assert.equal(sqlite.prepare("SELECT value FROM settings_v2 WHERE id='washer_pilot'").get(),undefined);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM pilot_wash_cycles').get().n,2);
});

test('stale concurrent binding update cannot erase another manager’s update', async t => {
  const {db}=createD1(t);
  const results=await Promise.allSettled([
    bindPilot(db,{device_id:'washer-01',name:'一号机'}),
    bindPilot(db,{device_id:'washer-02',name:'二号机'}),
  ]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.match(results.find(r=>r.status==='rejected').reason.message,/刷新后重试/);
  assert.equal((await readBindings(db)).length,1);
});

test('Webhook validation rejects local targets and keeps saved URL out of the response', async t => {
  const {db}=createD1(t);
  assert.deepEqual(publicAlertConfig(await readAlertConfig(db)),{enabled:false,timeout_minutes:15,has_webhook:false});
  for (const webhook_url of ['http://hooks.example.com','https://127.0.0.1','https://localhost.','https://[::1]','https://hook.local','https://user@example.com/notify','https://hook.example.com/#fragment']) {
    await assert.rejects(saveAlertConfig(db,{enabled:true,webhook_url}));
  }
  const url='https://discord.com/api/webhooks/fixture';
  const saved=await saveAlertConfig(db,{enabled:true,webhook_url:url,timeout_minutes:20});
  assert.deepEqual(publicAlertConfig(saved),{enabled:true,timeout_minutes:20,has_webhook:true});
  assert.equal((await saveAlertConfig(db,{enabled:false,timeout_minutes:15})).webhook_url,url);
  assert.equal(formatWebhookPayload(url,'标题','内容').content,'**标题**\n内容');
  t.mock.method(globalThis,'fetch',async (target, options)=>{
    assert.equal(target,url);
    assert.equal(options.redirect,'error');
    throw new Error('synthetic transport error');
  });
  await assert.rejects(testAlertWebhook(db),/Webhook 连接失败/);
});

test('fresh heartbeat and late backfill do not mask an outage; recovery retries and notifications do not repeat', async t => {
  const {db,sqlite}=createD1(t);
  await bindPilot(db,{device_id:'washer-01',name:'一号机'});
  await bindPilot(db,{device_id:'washer-02',name:'二号机'});
  await saveAlertConfig(db,{enabled:true,webhook_url:'https://notifications.example.com/hook'});
  const now=Date.now()+30*60_000;
  const stale=now-20*60_000;
  const heartbeat=sqlite.prepare('INSERT INTO pilot_gateway_status VALUES(?,?,?,?)');
  heartbeat.run('washer-01',now,now,JSON.stringify({connection:'offline',collected_at:stale}));
  const reading=sqlite.prepare('INSERT OR REPLACE INTO live_v2(device_id,payload,received_at) VALUES(?,?,?)');
  reading.run('washer-01',JSON.stringify({timestamp:stale}),now);
  const delivered=[];
  let failRecovery=true;
  t.mock.method(globalThis,'fetch',async (_, options)=>{
    const payload=JSON.parse(options.body);
    if (payload.title.includes('恢复')&&failRecovery) return new Response('retry',{status:503});
    delivered.push(payload.title);
    return new Response(null,{status:204});
  });
  const overlap=await Promise.all([checkOfflineAlerts(db,now),checkOfflineAlerts(db,now)]);
  assert.equal(overlap.reduce((total,x)=>total+x.alerted,0),1);
  assert.equal((await checkOfflineAlerts(db,now+1000)).alerted,0);
  reading.run('washer-01',JSON.stringify({timestamp:now+2000}),now+2000);
  assert.equal((await checkOfflineAlerts(db,now+2000)).recovered,0);
  failRecovery=false;
  assert.equal((await checkOfflineAlerts(db,now+3000)).recovered,1);
  assert.equal((await checkOfflineAlerts(db,now+4000)).recovered,0);
  assert.deepEqual(delivered,['绿电实验室 · 设备离线提醒','绿电实验室 · 设备已恢复在线']);
});

test('stopping a dedicated simulator does not trigger an offline webhook', async t => {
  const {db,sqlite}=createD1(t);
  const id='gml-sim-idle';
  await bindPilot(db,{device_id:id,name:'模拟机'});
  await saveAlertConfig(db,{enabled:true,webhook_url:'https://notifications.example.com/hook'});
  const ts=Date.now();
  sqlite.prepare('INSERT INTO live_v2(device_id,payload,received_at) VALUES(?,?,?)')
    .run(id,JSON.stringify({profile:'greenpower-simulator-v1',timestamp:ts}),ts);
  const notify=t.mock.method(globalThis,'fetch',async ()=>new Response(null,{status:204}));
  const result=await checkOfflineAlerts(db,ts+30*60_000);
  assert.equal(result.alerted,0);
  assert.equal(notify.mock.callCount(),0);
});
