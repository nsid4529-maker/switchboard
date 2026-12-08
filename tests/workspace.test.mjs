import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../server.mjs';
import { Store } from '../src/store.mjs';

async function fixture(t) {
  const store=new Store(':memory:',{seed:false}),events=new Map();let inserts=0;
  const calendar={listCalendars:async()=>[{id:'demo-calendar',name:'Demo'}],busy:async()=>[],getEvent:async(_,id)=>events.get(id)||null,insertEvent:async(_,body)=>{inserts++;events.set(body.id,{...body,status:'confirmed'});return events.get(body.id);}};
  const sent=[],app=createApp({store,provider:{verifyWebhook:(_,signature)=>signature==='fixture-signature'},calendar,googleConnection:{configured:true,connected:true},smsSender:{configured:true,send:async(to,body)=>{sent.push(body);return {status:'accepted'};}},env:{HOST:'127.0.0.1',RETELL_API_KEY:'fictional-test-key'}});
  app.customers.baseUrl='https://switchboard.example';
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');const origin=`http://127.0.0.1:${app.server.address().port}`;
  t.after(async()=>{await app.sms.stop();app.server.closeAllConnections();await new Promise(r=>app.server.close(r));store.close();});
  const line=store.create({businessName:'Fictional HVAC',bookingEnabled:true,bookingCalendarId:'demo-calendar',bookingLeadHours:0,bookingWeekdays:'1,2,3,4,5,6,7'});
  const base=`/api/lines/${line.id}/workspace`;
  const request=async(path,method='GET',data,headers={})=>{const r=await fetch(origin+path,{method,headers:{'Content-Type':'application/json',...headers},...(data===undefined?{}:{body:JSON.stringify(data)})});return {status:r.status,body:await r.json()};};
  await request(base+'/setup','POST',{revision:line.revision});
  const configured=store.line(line.id);store.update(line.id,{revision:configured.revision,customerRecordsEnabled:true});
  const customer=(await request(base+'/customers','POST',{version:0,phone:'+447700900101',fields:{name:'Demo customer',preference:'Mornings'}})).body.customer;
  return {...app,base,line:store.line(line.id),customer,request,events,calendar,sent,inserts:()=>inserts};
}

test('workspace creates, searches and updates customers with stable keys and stale-edit protection',async t=>{
  const f=await fixture(t),path=f.base+'/customers/'+f.customer.reference;
  assert.equal((await f.request(f.base+'?query=Demo')).body.customers.length,1);
  const read=(await f.request(path)).body.customer;assert.equal(read.phone,'+447700900101');
  const input={version:read.version,fields:{preference:'Afternoons'}};
  const saved=await f.request(path,'PUT',input);assert.equal(saved.status,200);assert.equal(saved.body.customer.customerKey,read.customerKey);
  assert.equal((await f.request(path,'PUT',input)).status,409);
  assert.equal((await f.request(path,'PUT',{version:2,fields:{preference:'Morning'},phone:'+447700900999'})).status,400);
  assert.equal((await f.request(path,'PUT',{version:2,fields:{invented:'x'}})).status,400);
  assert.match(f.workspace.export(f.line.id),/'\+447700900101/);
});

test('workspace request to calendar booking is idempotent and linked to customer history',async t=>{
  const f=await fixture(t),created=await f.request(f.base+'/requests','POST',{version:0,customerReference:f.customer.reference,title:'DEMO boiler consultation',notes:'Fictional appointment',status:'open'});
  assert.equal(created.status,201);const path=f.base+'/requests/'+created.body.request.id;
  const date=new Date(Date.now()+86400000).toISOString().slice(0,10);
  const available=await f.request(path+'/availability','POST',{date,requestVersion:created.body.request.version});assert.equal(available.status,200);assert.ok(available.body.slots.length);
  const input={slotToken:available.body.slots[0].token,callerName:'Demo customer',callbackNumber:'+447700900101',confirmed:true,requestVersion:created.body.request.version};
  assert.equal((await f.request(path+'/book','POST',{...input,confirmed:false})).status,400);
  assert.equal((await f.request(path+'/book','POST',{...input,callbackNumber:'+447700900999'})).status,400);
  const booked=await f.request(path+'/book','POST',input);assert.equal(booked.status,200,JSON.stringify(booked.body));assert.equal(booked.body.request.booking.status,'confirmed');
  assert.equal((await f.request(path+'/book','POST',input)).status,200);assert.equal(f.inserts(),1);
  const history=(await f.request(f.base+'/customers/'+f.customer.reference)).body;
  assert.ok(JSON.stringify(history).includes('confirmed'));
  assert.equal((await f.request(path,'PUT',{version:0,title:'Stale',notes:'',status:'done'})).status,409);
  const line=f.store.line(f.line.id);f.store.update(line.id,{revision:line.revision,bookingProvider:'microsoft',bookingCalendarId:'microsoft:other'});
  assert.equal((await f.request(path+'/book','POST',input)).status,409);assert.equal(f.inserts(),1);
});

test('booking rejects stale request confirmation after another operator changes the intake',async t=>{
  const f=await fixture(t),profile=f.store.line(f.line.id);
  f.store.update(profile.id,{revision:profile.revision,workflow:'custom_workflow',workflowGoal:'Capture a consultation enquiry',intakeFields:[{key:'property_address',label:'Property address',question:'Which property?',required:true}]});
  const created=f.workspace.saveRequest(f.line.id,null,{version:0,customerReference:f.customer.reference,title:'Fictional survey consultation',notes:'',status:'open',intakeAnswers:{property_address:'1 Original Demo Street'}},'owner');
  const path=f.base+'/requests/'+created.id,date=new Date(Date.now()+86400000).toISOString().slice(0,10);
  assert.equal((await f.request(path+'/availability','POST',{date})).status,409);
  const available=await f.request(path+'/availability','POST',{date,requestVersion:created.version});
  assert.equal(available.status,200,JSON.stringify(available.body));
  const input={slotToken:available.body.slots[0].token,callerName:'Demo customer',callbackNumber:'+447700900101',confirmed:true,requestVersion:created.version};
  const edited=f.workspace.saveRequest(f.line.id,created.id,{version:created.version,title:created.title,notes:'Corrected by another operator',status:'open',intakeAnswers:{property_address:'2 Corrected Demo Street'}},'other-owner');
  assert.equal((await f.request(path+'/availability','POST',{date,requestVersion:created.version})).status,409);
  assert.equal((await f.request(path+'/book','POST',input)).status,409);
  assert.equal(f.inserts(),0);
  const fresh=await f.request(path+'/availability','POST',{date,requestVersion:edited.version});
  assert.equal(fresh.status,200,JSON.stringify(fresh.body));
  const booked=await f.request(path+'/book','POST',{...input,slotToken:fresh.body.slots[0].token,requestVersion:edited.version});
  assert.equal(booked.status,200,JSON.stringify(booked.body));
  assert.equal(f.inserts(),1);
  const event=[...f.events.values()][0];
  assert.match(event.description,/Property address: 2 Corrected Demo Street/);
  assert.doesNotMatch(event.description,/1 Original Demo Street/);
});

test('legacy request edits and booking do not acquire later workflow intake requirements',async t=>{
  const f=await fixture(t),created=f.workspace.saveRequest(f.line.id,null,{version:0,customerReference:f.customer.reference,title:'Legacy consultation',notes:'Older request details',status:'open'},'owner');
  const raw=JSON.parse(f.store.db.prepare('SELECT value FROM workspace_requests WHERE id=?').get(created.id).value);
  delete raw.intakeFields;delete raw.intakeAnswers;
  f.store.db.prepare('UPDATE workspace_requests SET value=? WHERE id=?').run(JSON.stringify(raw),created.id);
  const profile=f.store.line(f.line.id);
  f.store.update(profile.id,{revision:profile.revision,workflow:'custom_workflow',workflowGoal:'New workflow',intakeFields:[{key:'new_field',label:'New field',question:'Different required question?',required:true}]});
  assert.deepEqual(f.workspace.bookingContext(f.line.id,created.id).profile.intakeFields,[]);
  const edited=f.workspace.saveRequest(f.line.id,created.id,{version:created.version,title:created.title,notes:'Only editing the notes',status:'open'},'owner');
  assert.deepEqual(edited.intakeFields,[]);
  assert.deepEqual(edited.intakeAnswers,{});
  assert.deepEqual(f.workspace.bookingContext(f.line.id,created.id).profile.intakeFields,[]);
});

test('a receptionist call ignores retained custom-workflow draft intake fields',async t=>{
  const f=await fixture(t),profile=f.store.line(f.line.id);
  const updated=f.store.update(profile.id,{revision:profile.revision,workflow:'receptionist',intakeFields:[{key:'old_field',label:'Old field',question:'Old required question?',required:true}]});
  f.store.setPrepared(updated.id,{agentId:'switched-workflow-agent',revision:updated.revision,version:0});
  const call=f.store.recordCall({event:'call_analyzed',call:{call_id:'switched-workflow-call',agent_id:'switched-workflow-agent',call_type:'phone_call',direction:'inbound',call_status:'ended',call_analysis:{call_summary:'Please call back',custom_analysis_data:{request:'Callback',call_outcome:'needs_callback'}}}});
  f.workspace.observe(call);
  const request=f.workspace.requests(updated.id)[0];
  assert.deepEqual(request.intakeFields,[]);
  assert.deepEqual(request.intakeAnswers,{});
});

test('workspace is tenant scoped and external CRM lines reject local mutations',async t=>{
  const f=await fixture(t),company=f.accounts.create({companyName:'Other company',email:'owner@example.test'}),token=await f.accounts.redeem(company.token,'a fictional password long enough');
  assert.equal((await f.request(f.base,'GET',undefined,{Cookie:`switchboard_session=${token}`})).status,404);
  const row=f.connections.row;f.connections.row=()=>({provider:'zoho'});
  assert.equal((await f.request(f.base)).status,409);
  assert.equal((await f.request(f.base+'/customers','POST',{version:0,phone:'+447700900102',fields:{name:'Blocked'}})).status,409);
  f.connections.row=row;
});

test('only verified inbound calls link to customers, and call-end redelivery preserves that proof',async t=>{
  const f=await fixture(t);f.store.setPrepared(f.line.id,{agentId:'demo-agent',revision:f.line.revision,version:0});
  // This test supplies a private verification link locally; no SMS leaves the fixture.
  const call={call_id:'demo-call',agent_id:'demo-agent',call_type:'phone_call',direction:'inbound',call_status:'ongoing',from_number:'+447700900101'};
  await f.customers.requestAccess(call,{mode:'existing',customerReference:f.customer.reference,confirmed:true});
  const token=f.sent.at(-1).match(/\/verify#([a-f0-9]{64})/)[1];f.customers.approval(token,true);
  f.customers.endCall(call.call_id);f.customers.endCall(call.call_id);
  const ended={id:call.call_id,lineId:f.line.id,agentId:'demo-agent',callType:'phone_call',direction:'inbound',summary:'Requested service',analysis:{}};
  f.workspace.observe(ended);f.workspace.observe(ended);
  const requests=f.workspace.requests(f.line.id);assert.equal(requests.length,1);assert.equal(requests[0].customerReference,f.customer.reference);
  f.workspace.observe({...ended,id:'unverified-call',analysis:{custom_analysis_data:{customer_reference:f.customer.reference}}});
  assert.equal(f.workspace.requests(f.line.id)[0].customerReference,null);
  assert.notEqual(f.customers.read(call).status,'verified');
  assert.throws(()=>f.customers.save(call,{version:1,changes:{preference:'Afternoons'},confirmed:true}),e=>e.status===403);
});

test('callbacks preserve old-client edits, enforce outcomes and keep calendar confirmation separate',async t=>{
  const f=await fixture(t),created=f.workspace.saveRequest(f.line.id,null,{version:0,customerReference:f.customer.reference,title:'Call about service',notes:'',status:'open'},'owner');
  assert.equal(created.callbackStatus,'not_required');assert.equal(created.callbackOverdue,false);
  const saved=f.workspace.saveRequest(f.line.id,created.id,{version:1,title:created.title,notes:'First attempt',status:'in_progress',assignee:' Service team ',callbackStatus:'pending',callbackDueAt:'2026-07-01T10:00:00+01:00',callbackOutcome:'no_answer'},'owner');
  assert.equal(saved.callbackDueAt,'2026-07-01T09:00:00.000Z');assert.equal(saved.assignee,'Service team');
  const oldClient={version:saved.version,title:saved.title,notes:'Notes from old client',status:'in_progress'};
  const edited=f.workspace.saveRequest(f.line.id,saved.id,oldClient,'owner');
  assert.equal(edited.callbackDueAt,saved.callbackDueAt);assert.equal(edited.callbackOutcome,'no_answer');assert.equal(edited.assignee,'Service team');
  assert.throws(()=>f.workspace.saveRequest(f.line.id,saved.id,oldClient,'owner'),e=>e.status===409);
  const update={...oldClient,version:edited.version};
  assert.throws(()=>f.workspace.saveRequest(f.line.id,saved.id,{...update,status:'done'},'owner'),e=>e.status===400);
  assert.throws(()=>f.workspace.saveRequest(f.line.id,saved.id,{...update,callbackStatus:'completed'},'owner'),e=>e.status===400);
  const completed=f.workspace.saveRequest(f.line.id,saved.id,{...update,callbackStatus:'completed',callbackOutcome:'reached'},'owner');
  assert.equal(completed.status,'in_progress');assert.equal(completed.booking,null);assert.ok(completed.callbackCompletedAt);assert.equal(completed.callbackOverdue,false);
  const done=f.workspace.saveRequest(f.line.id,saved.id,{version:completed.version,title:saved.title,notes:'Resolved',status:'done'},'owner');
  assert.equal(done.callbackCompletedAt,completed.callbackCompletedAt);assert.equal(done.booking,null);
});

test('callback dates reject ambiguous or impossible values and digest uses company timezone',async t=>{
  const f=await fixture(t),input={version:0,customerReference:f.customer.reference,title:'Timezone callback',notes:'',status:'open',callbackStatus:'pending'};
  for(const callbackDueAt of ['tomorrow','2026-07-01T10:00:00','2026-02-30T10:00:00Z','2026-01-01T24:00:00Z','2026-01-01T10:00:00+25:00',null,42])
    assert.throws(()=>f.workspace.saveRequest(f.line.id,null,{...input,callbackDueAt},'owner'),e=>e.status===400,JSON.stringify(callbackDueAt));
  const now=Date.parse('2026-07-01T23:30:00Z'); // 2 July in London.
  f.workspace.saveRequest(f.line.id,null,{...input,callbackDueAt:'2026-07-02T00:15:00+01:00'},'owner');
  f.workspace.saveRequest(f.line.id,null,{...input,callbackDueAt:'2026-07-02T12:00:00+01:00',assignee:'Desk'},'owner');
  f.workspace.saveRequest(f.line.id,null,{...input,callbackDueAt:''},'owner');
  const summary=f.workspace.callbackSummary(f.line.id,now);
  assert.equal(summary.date,'2026-07-02');assert.equal(summary.timezone,'Europe/London');
  assert.equal(summary.pending,3);assert.equal(summary.overdue,1);assert.equal(summary.dueToday,2);assert.equal(summary.unscheduled,1);assert.equal(summary.unassigned,2);
  assert.equal(summary.items.filter(item=>item.callbackOverdue).length,1);
  for(let i=0;i<100;i++)f.workspace.saveRequest(f.line.id,null,{...input,title:'Later request '+i,callbackDueAt:''},'owner');
  assert.equal(f.workspace.requests(f.line.id).length,100);
  const all=f.workspace.callbackSummary(f.line.id,now);assert.equal(all.pending,103);assert.equal(all.overdue,1);assert.equal(all.items.length,100);assert.equal(all.truncated,true);
});

test('unverified callbacks can be triaged without customer access and redelivery cannot reopen them',async t=>{
  const f=await fixture(t),call={id:'unverified-callback',lineId:f.line.id,agentId:'demo-agent',callType:'phone_call',direction:'inbound',summary:'Please call back',analysis:{custom_analysis_data:{call_outcome:'needs_callback',customer_reference:f.customer.reference,callback_number:'+447700900101'}}};
  f.workspace.observe(call);const pending=f.workspace.requests(f.line.id)[0];
  assert.equal(pending.callbackStatus,'pending');assert.equal(pending.customerReference,null);assert.equal(pending.callbackNumber,'+447700900101');
  const update={version:pending.version,title:pending.title,notes:'Triage only',status:'in_progress',assignee:'Reception',callbackDueAt:'2026-12-01T10:00:00Z'};
  const saved=f.workspace.saveRequest(f.line.id,pending.id,update,'owner');
  assert.equal(saved.customerReference,null);assert.equal(saved.callbackNumber,'+447700900101');
  assert.throws(()=>f.workspace.bookingContext(f.line.id,pending.id),e=>e.status===400);
  const done=f.workspace.saveRequest(f.line.id,pending.id,{...update,version:saved.version,status:'done',callbackStatus:'completed',callbackOutcome:'declined'},'owner');
  f.workspace.observe(call);assert.deepEqual(f.workspace.request(f.line.id,pending.id),done);
  f.workspace.observe({...call,id:'resolved-call',analysis:{custom_analysis_data:{call_outcome:'resolved'}}});
  assert.equal(f.workspace.requests(f.line.id)[0].callbackStatus,'not_required');
  const other=f.store.create({businessName:'Other company'});
  assert.equal(f.workspace.callbackSummary(other.id).pending,0);
  assert.throws(()=>f.workspace.request(other.id,pending.id),e=>e.status===404);
  assert.throws(()=>f.workspace.saveRequest(other.id,pending.id,{...update,version:done.version},'owner'),e=>e.status===404);
  const company=f.accounts.create({companyName:'Separate tenant',email:'tenant@example.test'}),token=await f.accounts.redeem(company.token,'a fictional password long enough');
  assert.equal((await f.request(f.base+'/requests','GET',undefined,{Cookie:`switchboard_session=${token}`})).status,404);
  assert.equal((await f.request(f.base+'/requests/'+pending.id,'PUT',{...update,version:done.version},{Cookie:`switchboard_session=${token}`})).status,404);
  f.connections.row=()=>({provider:'salesforce'});
  assert.throws(()=>f.workspace.callbackSummary(f.line.id),e=>e.status===409);
  assert.throws(()=>f.workspace.saveRequest(f.line.id,pending.id,{...update,version:done.version},'owner'),e=>e.status===409);
});


test('hangup creates a provisional callback without analysis and late analysis enriches it only once',async t=>{
  const f=await fixture(t);
  f.store.setPrepared(f.line.id,{agentId:'recovery-agent',revision:f.line.revision,version:0});
  const call={call_id:'hangup-before-analysis',agent_id:'recovery-agent',call_type:'phone_call',direction:'inbound',call_status:'ended',from_number:'+447700900101',end_timestamp:Date.now()};
  const webhook=(event,payload=call)=>f.request('/api/webhooks/retell','POST',{event,call:payload},{'x-retell-signature':'fixture-signature'});
  assert.equal((await webhook('call_ended')).status,200);
  const provisional=f.workspace.requests(f.line.id)[0];
  assert.equal(provisional.awaitingAnalysis,true);assert.equal(provisional.callbackStatus,'pending');
  assert.equal(provisional.customerReference,null);assert.equal(provisional.callbackNumber,call.from_number);
  assert.match(provisional.notes,/unverified callback route/);
  assert.equal((await webhook('call_ended')).status,200);
  assert.equal(f.workspace.requests(f.line.id).length,1);
  const analysed={...call,call_analysis:{call_summary:'Answered the opening-hours question.',custom_analysis_data:{request:'Opening hours',call_outcome:'resolved'}}};
  assert.equal((await webhook('call_analyzed',analysed)).status,200);
  const enriched=f.workspace.request(f.line.id,provisional.id);
  assert.equal(enriched.awaitingAnalysis,false);assert.equal(enriched.callbackStatus,'not_required');
  assert.equal(enriched.title,'Opening hours');assert.equal(enriched.version,2);
  await webhook('call_ended');await webhook('call_analyzed',analysed);
  assert.deepEqual(f.workspace.request(f.line.id,provisional.id),enriched);
});

test('analysis arriving after operator triage cannot overwrite ownership, notes or completed callback',async t=>{
  const f=await fixture(t),call={id:'triaged-hangup',lineId:f.line.id,agentId:'demo-agent',callType:'phone_call',direction:'inbound',status:'ended',fromNumber:'+447700900101',analysis:{}};
  f.workspace.observe(call);const initial=f.workspace.requests(f.line.id)[0];
  const done=f.workspace.saveRequest(f.line.id,initial.id,{version:1,title:'Already handled',notes:'Owner confirmed resolution',status:'done',assignee:'Reception',callbackStatus:'completed',callbackOutcome:'reached'},'owner');
  f.workspace.observe({...call,status:'analysed',summary:'Delayed automated summary',analysis:{custom_analysis_data:{call_outcome:'needs_callback',request:'Different automated title'}}});
  assert.deepEqual(f.workspace.request(f.line.id,initial.id),done);
});
