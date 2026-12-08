import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {Operations} from '../src/operations.mjs';
import {OperationNotifications} from '../src/operation-notifications.mjs';
import {SmallBusinessWorkspace} from '../src/workspace.mjs';
import {PrivacyService} from '../src/privacy.mjs';

function fixture(t) {
  const store=new Store(':memory:',{seed:false});
  store.db.exec('CREATE TABLE customer_access(call_id TEXT,line_id TEXT,created INTEGER,status TEXT,value TEXT)');
  const line=store.create({ownerAlertNumber:'+447700900111'},'company-a'),other=store.create({ownerAlertNumber:'+447700900222'},'company-b');
  let clock=Date.now();const sent=[];
  const sender={configured:true,send:async(to,body)=>{sent.push({to,body});return {status:'accepted',providerId:'SM'+'1'.repeat(32)};},delivery:async()=>({status:'delivered',providerId:'SM'+'1'.repeat(32)})};
  const operations=new Operations({store,now:()=>clock}),workspace=new SmallBusinessWorkspace({store,customers:{},connections:{row:()=>null}});
  const service=()=>new OperationNotifications({store,operations,workspace,sender,baseUrl:'https://switchboard.example',now:()=>clock});
  const notifications=service();t.after(async()=>{await notifications.stop();store.close();});
  const enable=(id=line.id)=>notifications.configure(id,{version:0,enabled:true,assignee:'Service desk',callbackMinutes:60},'owner');
  const call=(id='test-call',lineId=line.id)=>{
    const value={id,lineId,callType:'phone_call',direction:'inbound',status:'analysed',endedAt:new Date(clock).toISOString(),fromNumber:'+447700900333',analysis:{custom_analysis_data:{call_outcome:'resolved'}},summary:'PRIVATE_CUSTOMER_INFO'};
    store.db.prepare('INSERT INTO calls VALUES(?,?,?,?)').run(id,lineId,3,JSON.stringify(value));return value;
  };
  return {store,line,other,sender,sent,operations,workspace,notifications,enable,call,service,tick:(ms=1000)=>clock+=ms,now:()=>clock};
}

test('labelled tests use the durable worker, deduplicate, throttle and honour settings changes',async t=>{
  const f=fixture(t),input={version:1,operationId:'11111111-1111-4111-8111-111111111111'};
  assert.throws(()=>f.notifications.test(f.line.id,{...input,version:0}),{status:400});
  f.enable();assert.throws(()=>f.notifications.test(f.line.id,{...input,version:0}),{status:409});
  f.notifications.test(f.line.id,input);f.notifications.test(f.line.id,input);
  assert.throws(()=>f.notifications.test(f.line.id,{...input,operationId:'22222222-2222-4222-8222-222222222222'}),{status:429});
  await f.notifications.run();await f.notifications.run();assert.equal(f.sent.length,1);
  assert.match(f.sent[0].body,/Switchboard: TEST:/);assert.equal(f.sent[0].to,f.line.ownerAlertNumber);
  assert.equal(f.operations.list(f.line.id).length,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM workspace_requests').get().n,0);
  f.tick(30001);await f.notifications.run();assert.equal(f.notifications.status(f.line.id).recent[0].status,'delivered');
  f.tick(15*60000);f.notifications.test(f.line.id,{...input,operationId:'33333333-3333-4333-8333-333333333333'});
  f.notifications.configure(f.line.id,{...f.notifications.settings(f.line.id),enabled:false},'owner');
  await f.notifications.run();assert.equal(f.sent.length,1);assert.equal(f.notifications.status(f.line.id).recent[0].status,'skipped');
});

test('background discovers verification failures without dashboard access; defaults are off',async t=>{
  const f=fixture(t);f.call();
  f.store.db.prepare('INSERT INTO customer_access VALUES(?,?,?,?,?)').run('test-call',f.line.id,f.now(),'failed',JSON.stringify({smsStatus:'failed',token:'PRIVATE_TOKEN'}));
  await f.notifications.run();assert.equal(f.operations.list(f.line.id)[0].code,'sms_failed');assert.equal(f.sent.length,0);
  f.enable();await f.notifications.run();await f.notifications.run();
  assert.equal(f.sent.length,1);assert.equal(f.sent[0].to,f.line.ownerAlertNumber);
  assert.ok(!JSON.stringify(f.sent).includes('PRIVATE'));assert.ok(!f.sent[0].body.includes('+447700900333'));
  assert.equal(f.notifications.status(f.line.id).recent[0].status,'accepted');
  assert.equal(f.notifications.status(f.other.id).recent.length,0);
});

test('one notification per open episode; new failures after resolution get one new notice',async t=>{
  const f=fixture(t);f.enable();
  let alert=f.operations.recordFailure(f.line.id,{code:'calendar_failed',operationId:'first'});
  await Promise.all([f.notifications.run(),f.notifications.run()]);
  f.operations.recordFailure(f.line.id,{code:'calendar_failed',operationId:'second'});await f.notifications.run();assert.equal(f.sent.length,1);
  alert=f.operations.get(f.line.id,alert.id);f.operations.update(f.line.id,alert.id,{version:alert.version,status:'resolved'});
  f.operations.recordFailure(f.line.id,{code:'calendar_failed',operationId:'third'});await f.notifications.run();assert.equal(f.sent.length,2);
});

test('queued sends cancel when disabled, recipient changes, or incident is acknowledged',async t=>{
  for(const change of ['disable','recipient','acknowledge']) {
    const f=fixture(t);f.enable();const alert=f.operations.recordFailure(f.line.id,{code:'calendar_failed',operationId:'one'});f.notifications.scan();
    if(change==='disable')f.notifications.configure(f.line.id,{...f.notifications.settings(f.line.id),enabled:false},'owner');
    if(change==='recipient')f.store.update(f.line.id,{revision:f.line.revision,ownerAlertNumber:'+447700900444'});
    if(change==='acknowledge')f.operations.update(f.line.id,alert.id,{version:alert.version,status:'acknowledged'});
    await f.notifications.run();assert.equal(f.sent.length,0,change);assert.equal(f.notifications.status(f.line.id).recent[0].status,'skipped');
  }
});

test('unknown and rejected sends are visible, never retried or recursively alerted',async t=>{
  for(const definite of [true,false]) {
    const f=fixture(t);f.enable();let attempts=0;f.sender.send=async()=>{attempts++;throw Object.assign(new Error('PRIVATE_PROVIDER_ERROR'),{definite});};
    f.operations.recordFailure(f.line.id,{code:'sms_failed',operationId:'one'});
    await f.notifications.run();await f.notifications.run();f.tick(3600000);await f.notifications.run();
    assert.equal(attempts,1);const status=f.notifications.status(f.line.id);assert.equal(status.recent[0].status,definite?'failed':'unknown');
    assert.ok(!JSON.stringify(status).includes('PRIVATE'));assert.equal(f.operations.list(f.line.id).length,1);
  }
});

test('interrupted send survives worker restart as unknown, with no resend',async t=>{
  const f=fixture(t);f.enable();f.operations.recordFailure(f.line.id,{code:'calendar_failed',operationId:'one'});f.notifications.scan();
  const id=f.notifications.status(f.line.id).recent[0].id;f.notifications.write({...f.notifications.get(id),status:'sending'});
  const restarted=f.service();await restarted.run();assert.equal(restarted.get(id).status,'unknown');assert.equal(f.sent.length,0);await restarted.stop();
});

test('failed call becomes assigned callback even if analysis says resolved; staff triage wins',async t=>{
  const f=fixture(t);f.enable();const call=f.call();f.workspace.observe(call);
  f.operations.recordFailure(f.line.id,{code:'calendar_uncertain',operationId:'one',callId:call.id});
  await f.notifications.run();const row=f.store.db.prepare('SELECT * FROM workspace_requests WHERE call_id=?').get(call.id),value=JSON.parse(row.value);
  assert.equal(value.callbackStatus,'pending');assert.equal(value.assignee,'Service desk');assert.equal(value.callbackDueAt,new Date(f.now()+3600000).toISOString());
  value.actor='staff';value.assignee='Alice';value.callbackDueAt=new Date(f.now()+7200000).toISOString();
  f.store.db.prepare('UPDATE workspace_requests SET value=? WHERE id=?').run(JSON.stringify(value),row.id);
  f.tick();await f.notifications.run();assert.equal(JSON.parse(f.store.db.prepare('SELECT value FROM workspace_requests WHERE id=?').get(row.id).value).assignee,'Alice');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM workspace_requests').get().n,1);
});

test('overdue notices deduplicate per deadline and stop on completion or rescheduling',async t=>{
  const f=fixture(t);f.enable();const call=f.call();call.analysis.custom_analysis_data.call_outcome='needs_callback';f.workspace.observe(call);
  await f.notifications.run();assert.equal(f.sent.length,0);f.tick(3600001);await f.notifications.run();await f.notifications.run();assert.equal(f.sent.length,1);
  const row=f.store.db.prepare('SELECT * FROM workspace_requests WHERE call_id=?').get(call.id),value=JSON.parse(row.value);
  value.callbackDueAt=new Date(f.now()+60000).toISOString();value.actor='staff';
  f.store.db.prepare('UPDATE workspace_requests SET value=? WHERE id=?').run(JSON.stringify(value),row.id);
  f.tick(60001);f.notifications.scan();value.callbackStatus='completed';
  f.store.db.prepare('UPDATE workspace_requests SET value=? WHERE id=?').run(JSON.stringify(value),row.id);
  await f.notifications.run();assert.equal(f.sent.length,1);assert.equal(f.notifications.status(f.line.id).recent[0].status,'skipped');
});

test('notifications validate configuration and do not cross company lines',async t=>{
  const f=fixture(t);assert.throws(()=>f.notifications.configure(f.line.id,{version:0,enabled:true,assignee:'',callbackMinutes:60},'owner'),{status:400});
  f.enable();assert.throws(()=>f.enable(),{status:409});
  f.operations.recordFailure(f.other.id,{code:'calendar_failed',operationId:'other'});await f.notifications.run();assert.equal(f.sent.length,0);
  const privateInventory=new PrivacyService({store:f.store}).snapshot(f.line.id);assert.deepEqual(privateInventory.unsupported,[]);
  assert.equal(privateInventory.rows.operation_notification_settings.length,1);
});

test('incident bursts are throttled per line and deferred sends remain cancellable',async t=>{
  const f=fixture(t);f.enable();
  for(const code of ['calendar_failed','crm_failed','sms_failed','email_failed'])f.operations.recordFailure(f.line.id,{code,operationId:code});
  await f.notifications.run();assert.equal(f.sent.length,3);assert.equal(f.notifications.status(f.line.id).recent.filter(item=>item.status==='pending').length,1);
  f.tick(15*60000+1);await f.notifications.run();assert.equal(f.sent.length,4);
});

test('one line scan failure does not prevent another company receiving alerts',async t=>{
  const f=fixture(t);f.enable();f.enable(f.other.id);
  const refresh=f.operations.refreshOutboxes.bind(f.operations);f.operations.refreshOutboxes=id=>{if(id===f.line.id)throw new Error('PRIVATE');return refresh(id);};
  f.operations.recordFailure(f.other.id,{code:'calendar_failed',operationId:'other'});
  await f.notifications.run();assert.equal(f.sent.length,1);assert.equal(f.sent[0].to,f.other.ownerAlertNumber);assert.equal(f.notifications.scanFailed,true);
});
