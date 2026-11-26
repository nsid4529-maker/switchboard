import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../server.mjs';
import { Store } from '../src/store.mjs';

async function fixture(t) {
  const store=new Store(':memory:',{seed:false}),events=new Map();let inserts=0;
  const calendar={listCalendars:async()=>[{id:'demo-calendar',name:'Demo'}],busy:async()=>[],getEvent:async(_,id)=>events.get(id)||null,insertEvent:async(_,body)=>{inserts++;events.set(body.id,{...body,status:'confirmed'});return events.get(body.id);}};
  const sent=[],app=createApp({store,calendar,googleConnection:{configured:true,connected:true},smsSender:{configured:true,send:async(to,body)=>{sent.push(body);return {status:'accepted'};}},env:{HOST:'127.0.0.1'}});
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
  const available=await f.request(path+'/availability','POST',{date});assert.equal(available.status,200);assert.ok(available.body.slots.length);
  const input={slotToken:available.body.slots[0].token,callerName:'Demo customer',callbackNumber:'+447700900101',confirmed:true};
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
