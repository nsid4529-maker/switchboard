import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createApp} from '../server.mjs';
import {Store} from '../src/store.mjs';
import {PrivacyService} from '../src/privacy.mjs';

const now=Date.parse('2026-11-26T12:00:00Z'),old='2026-01-01T12:00:00Z',day=86400000,json=JSON.stringify;
function fixture(t) {
  const store=new Store(':memory:',{seed:false}),app=createApp({store,env:{HOST:'127.0.0.1'}}),db=store.db;
  t.after(()=>store.close());
  const a=app.accounts.create({companyName:'Demo A',email:'a@example.test'}),b=app.accounts.create({companyName:'Demo B',email:'b@example.test'});
  const principal=company=>({role:'company',companyId:company.company.id,userId:db.prepare('SELECT id FROM company_users WHERE company_id=?').get(company.company.id).id});
  const privacy=new PrivacyService({store,now:()=>now});
  return {...app,privacy,db,a,b,pa:principal(a),pb:principal(b)};
}
function seed(f,line,prefix,{request=true}={}) {
  const {db}=f,id=prefix+'-call',ref=prefix+'-customer',secret=prefix+'-PRIVATE-CALL-CONTENT';
  db.prepare('INSERT INTO customer_records VALUES(?,?,?,1,?,?)').run(line.id,ref,prefix==='a'?'+447700900101':'+447700900102',json({fields:{name:prefix+'-customer-name'},updatedAt:old}),prefix+'-key');
  db.prepare('INSERT INTO calls VALUES(?,?,3,?)').run(id,line.id,json({id,lineId:line.id,agentId:prefix+'-agent',endedAt:old,status:'analysed',summary:secret}));
  db.prepare('INSERT INTO customer_access VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,prefix+'-agent',line.id,ref,prefix+'-hash',null,1,2,'verified_ended',json({note:secret}));
  if(request)db.prepare('INSERT INTO workspace_requests VALUES(?,?,?,?,1,?)').run(prefix+'-request',line.id,ref,id,json({title:secret,status:'done',callbackStatus:'completed',updatedAt:old}));
  db.prepare('INSERT INTO customer_changes(line_id,reference,call_id,value) VALUES(?,?,?,?)').run(line.id,ref,id,json({before:secret}));
  db.prepare('INSERT INTO customer_changes(line_id,reference,call_id,value) VALUES(?,?,NULL,?)').run(line.id,ref,json({callId:id,kind:'contact_verified',note:secret}));
  db.prepare('INSERT INTO job_reviews VALUES(?,?)').run(id,json({notes:secret}));
  for(const table of ['sms_outbox','owner_alert_outbox','handoff_outbox'])db.prepare(`INSERT INTO ${table} VALUES(?,'delivered',0,?)`).run(id,json({body:secret}));
  db.prepare("INSERT INTO email_outbox VALUES(?,?,'accepted',0,?)").run(id,line.id,json({callId:id,body:secret}));
  db.prepare('INSERT INTO brain_observations VALUES(?,?,?)').run(id,line.id,json({content:secret}));
  db.prepare('INSERT INTO brain_entries VALUES(?,?,?)').run(prefix+'-note',line.id,json({id:prefix+'-note',observationId:id,status:'draft',content:secret}));
  db.prepare('INSERT INTO brain_history(entry_id,line_id,value) VALUES(?,?,?)').run(prefix+'-note',line.id,json({content:secret}));
  const booking={callId:id,calendarId:prefix+'-calendar',eventId:prefix+'-event',calendarProvider:'microsoft',status:'confirmed',start:1,end:2,callerName:secret,customer:{lineId:line.id,customerId:ref}};
  db.prepare('INSERT INTO calendar_bookings VALUES(?,?,1,2,?)').run(id,booking.calendarId,json(booking));
  db.prepare('INSERT INTO calendar_offers VALUES(?,?,?,?,1,2,3)').run(prefix+'-offer',id,prefix+'-agent',secret);
  db.exec('CREATE TABLE IF NOT EXISTS microsoft_booking_attempts (company_id TEXT NOT NULL,calendar_id TEXT NOT NULL,booking_id TEXT NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(company_id,calendar_id,booking_id))');
  db.prepare('INSERT INTO microsoft_booking_attempts VALUES(?,?,?,?)').run(line.companyId,booking.calendarId,booking.eventId,secret);
  db.prepare('INSERT INTO demo_sessions VALUES(?,?,?,?,?,?,?)').run(prefix+'-agent',id,line.id,'fixture',ref,json({notes:secret}),old);
  db.prepare('INSERT INTO hvac_record_updates VALUES(?,?,?,?,?)').run(id,prefix+'-agent',line.id,ref,json({notes:secret}));
  db.prepare('INSERT INTO hvac_booking_links VALUES(?,?,?,?,?)').run(id,prefix+'-agent',line.id,ref,'site');
  db.prepare("INSERT INTO operation_alerts VALUES(?,?,'call_failed','resolved',?)").run(prefix+'-alert',line.id,json({callId:id,message:secret}));
  db.prepare('INSERT INTO operation_alert_audit(alert_id,line_id,value) VALUES(?,?,?)').run(prefix+'-alert',line.id,json({note:secret}));
  db.prepare("INSERT INTO operation_failures(line_id,code,event_key) VALUES(?,'call_failed',?)").run(line.id,createHash('sha256').update(id).digest('hex'));
  return {id,ref,secret};
}

test('manual call retention deletes linked local copies transactionally but retains customers and the other tenant',t=>{
  const f=fixture(t),a=seed(f,f.a.line,'a'),b=seed(f,f.b.line,'b');
  f.db.prepare('INSERT INTO source_connections VALUES(?,?,1,?,?)').run('source-a',f.a.line.id,json({kind:'salesforce'}),'fixture-credentials');
  f.db.prepare('INSERT INTO source_records VALUES(?,?,?)').run('source-a',a.ref,'external-customer');
  f.db.prepare('INSERT INTO source_read_receipts VALUES(?,?,?,?,?,1,1,?,?,2)').run('read-a',a.id,'a-agent','source-a',a.ref,'v1',a.secret);
  f.db.prepare('INSERT INTO source_write_receipts VALUES(?,?,?,?,?,?,?,?)').run('write-a',a.id,'a-agent','source-a',a.ref,'fingerprint','confirmed',json({note:a.secret}));
  const plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);
  assert.equal(plan.canExecute,true);assert.equal(plan.mode,'retention');assert.equal(plan.counts.calls,1);assert.equal(plan.counts.customer_records,undefined);
  assert.throws(()=>f.privacy.execute(f.a.line.id,{planToken:plan.planToken},f.pa),e=>e.status===400);
  const result=f.privacy.execute(f.a.line.id,{planToken:plan.planToken,confirmed:true},f.pa);
  assert.equal(result.externalDeletionComplete,false);assert.ok(result.externalRequired.length);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM calls WHERE line_id=?').get(f.a.line.id).n,0);
  assert.ok(f.customers.record(f.a.line.id,a.ref));assert.ok(f.db.prepare('SELECT 1 FROM calls WHERE id=?').get(b.id));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM source_records').get().n,1);assert.equal(f.db.prepare('SELECT count(*) AS n FROM source_write_receipts').get().n,0);
  for(const table of f.privacy.tables())assert.equal(json(f.db.prepare(`SELECT * FROM ${table}`).all()).includes(a.secret),false,table+' retained call data');
  assert.equal(f.privacy.isDeletedCall(a.id),true);assert.equal(f.privacy.isDeletedCall(b.id),false);
  assert.throws(()=>f.privacy.execute(f.a.line.id,{planToken:plan.planToken,confirmed:true},f.pa),e=>e.status===409);
});

test('explicit customer deletion is separate from retention and removes linked customer audits',t=>{
  const f=fixture(t),a=seed(f,f.a.line,'a');
  f.db.prepare('INSERT INTO calls VALUES(?,?,3,?)').run('unrelated',f.a.line.id,json({endedAt:old,summary:'Retain unrelated history'}));
  const plan=f.privacy.preview(f.a.line.id,{retentionDays:30,customerReferences:[a.ref]},f.pa);
  assert.equal(plan.mode,'customers');assert.equal(plan.cutoff,null);assert.equal(plan.counts.customer_records,1);
  f.privacy.execute(f.a.line.id,{planToken:plan.planToken,confirmed:true},f.pa);
  assert.equal(f.customers.record(f.a.line.id,a.ref),null);assert.ok(f.db.prepare("SELECT 1 FROM calls WHERE id='unrelated'").get());
  for(const table of ['customer_access','customer_changes','workspace_requests','calendar_bookings'])assert.equal(f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,0,table);
});

test('future and uncertain bookings, pending callbacks and active verification block destructive deletion',t=>{
  const f=fixture(t),a=seed(f,f.a.line,'a');
  f.db.prepare('UPDATE calendar_bookings SET end=? WHERE call_id=?').run(now+day,a.id);
  let plan=f.privacy.preview(f.a.line.id,{retentionDays:30,customerReferences:[a.ref]},f.pa);
  assert.equal(plan.canExecute,false);assert.ok(plan.blocked.some(row=>row.reason==='future_or_uncertain_booking'));
  assert.throws(()=>f.privacy.execute(f.a.line.id,{planToken:plan.planToken,confirmed:true},f.pa),e=>e.status===409);
  f.db.prepare("UPDATE calendar_bookings SET end=2,value=json_set(value,'$.status','pending') WHERE call_id=?").run(a.id);
  plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);assert.equal(plan.canExecute,false);
  f.db.prepare("UPDATE calendar_bookings SET value=json_set(value,'$.status','confirmed') WHERE call_id=?").run(a.id);
  f.db.prepare("UPDATE workspace_requests SET value=json_set(value,'$.callbackStatus','pending')").run();
  plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);assert.equal(plan.canExecute,false);assert.ok(plan.blocked.some(row=>row.reason==='request_still_open'));
  f.db.prepare("UPDATE workspace_requests SET value=json_set(value,'$.callbackStatus','completed')").run();
  f.db.prepare("UPDATE customer_access SET status='verified',expires=?").run(now+60000);
  plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);assert.equal(plan.canExecute,false);assert.ok(plan.blocked.some(row=>row.reason==='active_customer_access'));
});

test('plans are tenant and actor bound, expire, and reject data changes after preview',t=>{
  const f=fixture(t);seed(f,f.a.line,'a');seed(f,f.b.line,'b');
  for(const method of ['inventory','preview'])assert.throws(()=>method==='inventory'?f.privacy.inventory(f.a.line.id,f.pb):f.privacy.preview(f.a.line.id,{retentionDays:30},f.pb),e=>e.status===404);
  assert.throws(()=>f.privacy.inventory(f.a.line.id,{role:'company',companyId:f.a.company.id,userId:'invented'}),e=>e.status===404);
  const plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);
  assert.throws(()=>f.privacy.execute(f.b.line.id,{planToken:plan.planToken,confirmed:true},f.pb),e=>e.status===409);
  f.db.prepare("UPDATE job_reviews SET value=? WHERE call_id='a-call'").run(json({notes:'Changed after preview'}));
  assert.throws(()=>f.privacy.execute(f.a.line.id,{planToken:plan.planToken,confirmed:true},f.pa),e=>e.status===409);
  const fresh=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);f.privacy.now=()=>now+11*60000;
  assert.throws(()=>f.privacy.execute(f.a.line.id,{planToken:fresh.planToken,confirmed:true},f.pa),e=>e.status===409);
});

test('deletion failure rolls back every table and replay marker',t=>{
  const f=fixture(t),a=seed(f,f.a.line,'a'),plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);
  f.db.exec("CREATE TRIGGER refuse_call_delete BEFORE DELETE ON calls BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.throws(()=>f.privacy.execute(f.a.line.id,{planToken:plan.planToken,confirmed:true},f.pa),/fixture failure/);
  assert.equal(f.privacy.isDeletedCall(a.id),false);assert.equal(f.db.prepare('SELECT count(*) AS n FROM brain_history').get().n,1);assert.equal(f.db.prepare('SELECT count(*) AS n FROM sms_outbox').get().n,1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM privacy_purges').get().n,0);
});

test('deployed brain notes and unresolved outbound delivery require review',t=>{
  const f=fixture(t),a=seed(f,f.a.line,'a');
  f.db.prepare('INSERT INTO deployments VALUES(?,?,1)').run('a-agent',f.a.line.id);
  f.db.prepare('INSERT INTO booking_agent_settings VALUES(?,?)').run('a-agent',json({brain:{entries:[{id:'a-note',content:a.secret}]}}));
  let plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);assert.equal(plan.canExecute,false);assert.ok(plan.blocked.some(row=>row.reason==='brain_note_in_agent_snapshot'));
  f.db.prepare('DELETE FROM booking_agent_settings').run();f.db.prepare("UPDATE sms_outbox SET status='unknown'").run();
  plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);assert.equal(plan.canExecute,false);assert.ok(plan.blocked.some(row=>row.reason==='message_delivery_incomplete'));
});

test('approved resource jobs and unresolved CRM writes keep their local reconciliation state',t=>{
  const f=fixture(t),a=seed(f,f.a.line,'a');
  f.db.prepare('INSERT INTO source_connections VALUES(?,?,1,?,?)').run('source-a',f.a.line.id,json({kind:'salesforce'}),'fixture-credentials');
  f.db.prepare('INSERT INTO source_write_receipts VALUES(?,?,?,?,?,?,?,?)').run('write-a',a.id,'a-agent','source-a',a.ref,'fingerprint','unknown',json({note:a.secret}));
  let plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);assert.equal(plan.canExecute,false);assert.ok(plan.blocked.some(row=>row.reason==='crm_write_unresolved'));
  f.db.prepare("UPDATE source_write_receipts SET state='rejected'").run();
  f.db.prepare('INSERT INTO approved_jobs VALUES(?,?,?,?,?)').run('job-a',f.a.line.id,a.id,'JOB-A',json({details:a.secret,callbackNumber:'+447700900101'}));
  plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);assert.equal(plan.canExecute,false);assert.ok(plan.blocked.some(row=>row.reason==='approved_job_requires_review'));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM approved_jobs').get().n,1);
});

test('retention rejects missing policy, unknown data tables and external CRM customer deletion',t=>{
  const f=fixture(t),a=seed(f,f.a.line,'a');
  for(const retentionDays of [undefined,0,3651,1.5,'30'])assert.throws(()=>f.privacy.preview(f.a.line.id,{retentionDays},f.pa),e=>e.status===400);
  assert.equal(f.privacy.inventory(f.a.line.id,f.pa).automaticDeletion,false);
  f.db.prepare('INSERT INTO source_connections VALUES(?,?,1,?,?)').run('source-a',f.a.line.id,json({kind:'salesforce'}),'fixture-secret');
  assert.throws(()=>f.privacy.preview(f.a.line.id,{retentionDays:30,customerReferences:[a.ref]},f.pa),e=>e.status===409);
  f.db.exec('CREATE TABLE unreviewed_copy(line_id TEXT,value TEXT)');
  assert.deepEqual(f.privacy.inventory(f.a.line.id,f.pa).unsupportedTables,['unreviewed_copy']);
  assert.throws(()=>f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa),e=>e.status===409);
});

test('retention includes linked notification receipts and protects an in-flight send',t=>{
  const f=fixture(t);seed(f,f.a.line,'a');seed(f,f.b.line,'b');
  for(const prefix of ['a','b'])f.db.prepare('INSERT INTO operation_notification_outbox VALUES(?,?,0,?)').run(prefix+'-notice','sending',json({lineId:prefix==='a'?f.a.line.id:f.b.line.id,alertId:prefix+'-alert',to:'+447700900111'}));
  let plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);assert.ok(plan.blocked.some(item=>item.reason==='notification_send_in_progress'));
  f.db.prepare("UPDATE operation_notification_outbox SET status='delivered' WHERE call_id='a-notice'").run();
  plan=f.privacy.preview(f.a.line.id,{retentionDays:30},f.pa);assert.equal(plan.counts.operation_notification_outbox,1);
  f.privacy.execute(f.a.line.id,{planToken:plan.planToken,confirmed:true},f.pa);
  assert.equal(f.db.prepare("SELECT 1 FROM operation_notification_outbox WHERE call_id='a-notice'").get(),undefined);
  assert.ok(f.db.prepare("SELECT 1 FROM operation_notification_outbox WHERE call_id='b-notice'").get());
});
