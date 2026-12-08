import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createApp} from '../server.mjs';
import {Store} from '../src/store.mjs';

async function fixture(t,options={}) {
  const store=new Store(':memory:',{seed:false});let patches=0,failRead=false;
  let remote={phoneNumber:'+447700900111',fallbackNumber:'',paused:false,hasWebhook:false,agents:[{agentId:'demo-agent',version:0}]};
  const provider={getRouting:async()=>{if(failRead)throw new Error('PRIVATE_PROVIDER_ERROR');return {...remote};},setRouting:async(_,value)=>{patches++;remote={...remote,...value};},verifyWebhook:()=>true};
  const app=createApp({store,provider,calendar:options.calendar,smsSender:options.smsSender,googleConnection:options.googleConnection,env:{HOST:'127.0.0.1',RETELL_API_KEY:'fake-test-only'}});
  const line=store.create({name:'Fictional HVAC',phoneNumber:remote.phoneNumber,...options.line});store.setPrepared(line.id,{agentId:'demo-agent',version:0,revision:line.revision});store.setLive(line.id);
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  const request=async(path,method='GET',body,cookie)=>{const response=await fetch(`http://127.0.0.1:${app.server.address().port}${path}`,{method,headers:{'Content-Type':'application/json',...(cookie?{Cookie:`switchboard_session=${cookie}`}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,body:await response.json()};};
  t.after(async()=>{await app.sms.stop();app.server.closeAllConnections();await new Promise(resolve=>app.server.close(resolve));store.close();});
  return {...app,line,request,patches:()=>patches,setFail:()=>{failRead=true;}};
}

test('routing HTTP flow scopes company access, confirms provider pause and deduplicates mutation',async t=>{
  const f=await fixture(t),base=`/api/lines/${f.line.id}`;
  const other=f.accounts.create({companyName:'Other tenant',email:'owner@other.example'}),token=await f.accounts.redeem(other.token,'a long fictional password');
  assert.equal((await f.request(base+'/routing','GET',undefined,token)).status,404);
  assert.equal((await f.request(base+'/routing/check','POST',{},token)).status,404);
  let result=await f.request(base+'/routing','PUT',{version:0,mode:'direct',fallbackNumber:'+447700900222'});assert.equal(result.status,200);
  result=await f.request(base+'/routing/check','POST',{});assert.equal(result.body.routing.observed.paused,false);
  const input={version:result.body.routing.version,paused:true,confirmed:true,fallbackConfirmed:true,operationId:'http-pause-demo'};
  result=await f.request(base+'/routing/pause','POST',input);assert.equal(result.body.routing.operation.status,'verified');assert.equal(result.body.routing.observed.paused,true);
  assert.equal((await f.request(base+'/routing/pause','POST',input)).status,200);assert.equal(f.patches(),1);
  assert.equal(f.store.line(f.line.id).revision,f.line.revision);
  f.setFail();result=await f.request(base+'/routing/check','POST',{});assert.equal(result.status,500);assert.ok(!JSON.stringify(result.body).includes('PRIVATE_PROVIDER'));
  const alerts=(await f.request(base+'/operations')).body.alerts;assert.equal(alerts[0].code,'routing_failed');
  assert.equal((await f.request(base+'/operations/'+alerts[0].id,'PUT',{version:alerts[0].version,status:'resolved'},token)).status,404);
  const updated=await f.request(base+'/operations/'+alerts[0].id,'PUT',{version:alerts[0].version,status:'acknowledged'});assert.equal(updated.body.alert.status,'acknowledged');
  assert.equal((await f.request(base+'/operations/'+alerts[0].id,'PUT',{version:alerts[0].version,status:'resolved'})).status,409);
});

test('failed ended calls create one alert before analysis, while normal verification pending does not',async t=>{
  const f=await fixture(t),base=`/api/lines/${f.line.id}`;
  const call={call_id:'failure-call',agent_id:'demo-agent',call_type:'phone_call',direction:'inbound',call_status:'error',disconnection_reason:'error_llm_websocket_open',from_number:'+447700900333'};
  for(const event of ['call_ended','call_ended','call_analyzed'])assert.equal((await f.request('/api/webhooks/retell','POST',{event,call})).status,200);
  const alerts=(await f.request(base+'/operations')).body.alerts;assert.equal(alerts.length,1);assert.equal(alerts[0].code,'call_failed');assert.equal(alerts[0].occurrences,1);
  f.connections.requestAccess=async()=>({status:'pending',message:'Awaiting approval'});
  const pending=await f.request('/api/tools/customers/access','POST',{name:'request_customer_access',call,args:{}});assert.equal(pending.body.status,'pending');
  assert.equal((await f.request(base+'/operations')).body.alerts.length,1);
});

test('deletion waits for active caller work and rejects webhook/tool replays afterward',async t=>{
  const f=await fixture(t),base=`/api/lines/${f.line.id}`,call={call_id:'retention-call',agent_id:'demo-agent',call_type:'phone_call',direction:'inbound',call_status:'ended',end_timestamp:Date.now()-40*86400000};
  f.store.recordCall({event:'call_ended',call});
  const preview=await f.request(base+'/privacy/preview','POST',{retentionDays:30,customerReferences:[]});assert.equal(preview.status,200);assert.equal(preview.body.counts.calls,1);
  let release,started;const entered=new Promise(r=>started=r);
  f.connections.requestAccess=async()=>{started();await new Promise(r=>release=r);return {status:'pending'};};
  const pending=f.request('/api/tools/customers/access','POST',{name:'request_customer_access',call:{...call,call_status:'ongoing'},args:{}});await entered;
  const input={planToken:preview.body.planToken,confirmed:true};
  assert.equal((await f.request(base+'/privacy/execute','POST',input)).status,409);
  release();assert.equal((await pending).status,200);
  const removed=await f.request(base+'/privacy/execute','POST',input);assert.equal(removed.status,200);assert.equal(removed.body.externalDeletionComplete,false);
  assert.equal(f.store.calls(f.line.id).length,0);
  assert.equal((await f.request('/api/webhooks/retell','POST',{event:'call_ended',call})).status,200);assert.equal(f.store.calls(f.line.id).length,0);
  for(const [path,name,args] of [['customers/access','request_customer_access',{}],['calendar/availability','check_availability',{date:'2026-12-01'}],['handoff/note','send_handoff_note',{}]]) {
    const replay=await f.request('/api/tools/'+path,'POST',{name,call:{...call,call_status:'ongoing'},args});assert.equal(replay.status,410,path);
  }
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM calendar_offers').get().n,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM handoff_outbox').get().n,0);
});

test('calendar availability cannot finish writing offers after a concurrent deletion',async t=>{
  let release,started;const entered=new Promise(r=>started=r);
  const f=await fixture(t,{line:{bookingEnabled:true,bookingCalendarId:'fictional-calendar',bookingLeadHours:0,bookingWeekdays:'1,2,3,4,5,6,7'},googleConnection:{configured:true,connected:true},calendar:{busy:async()=>{started();await new Promise(r=>release=r);return [];}}});
  const base=`/api/lines/${f.line.id}`,call={call_id:'calendar-race-call',agent_id:'demo-agent',call_type:'phone_call',direction:'inbound',call_status:'ended',end_timestamp:Date.now()-40*86400000};
  f.store.recordCall({event:'call_ended',call});
  const preview=await f.request(base+'/privacy/preview','POST',{retentionDays:30});assert.equal(preview.body.canExecute,true);
  const pending=f.request('/api/tools/calendar/availability','POST',{name:'check_availability',call:{...call,call_status:'ongoing'},args:{date:new Date(Date.now()+86400000).toISOString().slice(0,10)}});await entered;
  assert.equal((await f.request(base+'/privacy/execute','POST',{planToken:preview.body.planToken,confirmed:true})).status,409);
  release();const result=await pending;assert.equal(result.status,200);assert.ok(result.body.slots.length);
  assert.equal(f.store.calls(f.line.id).length,1);
  assert.equal((await f.request(base+'/privacy/execute','POST',{planToken:preview.body.planToken,confirmed:true})).status,409,'changed plan is not reused');
  const revised=await f.request(base+'/privacy/preview','POST',{retentionDays:30});assert.equal(revised.body.canExecute,false,'unexpired offers protect the call');
});

test('notification settings are tenant scoped, version checked, and failures notify without dashboard reads',async t=>{
  const messages=[],f=await fixture(t,{line:{ownerAlertNumber:'+447700900222'},smsSender:{configured:true,send:async(to,body)=>{messages.push({to,body});return {status:'accepted',providerId:'SM'+'1'.repeat(32)};},delivery:async()=>({status:'delivered',providerId:'SM'+'1'.repeat(32)})}});
  t.after(()=>f.operationNotifications.stop());
  const base=`/api/lines/${f.line.id}/operations/notifications`;
  const other=f.accounts.create({companyName:'Other owner',email:'owner@other.example'}),token=await f.accounts.redeem(other.token,'a long fictional password');
  const input={version:0,enabled:true,assignee:'Demo service desk',callbackMinutes:30};
  assert.equal((await f.request(base,'GET',undefined,token)).status,404);
  assert.equal((await f.request(base,'PUT',input,token)).status,404);
  assert.equal((await f.request(base,'POST',{version:1,operationId:'11111111-1111-4111-8111-111111111111'},token)).status,404);
  assert.equal((await f.request(base,'GET')).body.settings.enabled,false);
  assert.equal((await f.request(base,'PUT',input)).status,200);
  assert.equal((await f.request(base,'PUT',input)).status,409);
  const call={call_id:'notification-call',agent_id:'demo-agent',call_type:'phone_call',direction:'inbound',call_status:'error',disconnection_reason:'error_llm_websocket_open',end_timestamp:Date.now(),from_number:'+447700900333'};
  for(const event of ['call_ended','call_ended'])assert.equal((await f.request('/api/webhooks/retell','POST',{event,call})).status,200);
  await f.operationNotifications.run();assert.equal(messages.length,1);assert.equal(messages[0].to,'+447700900222');
  const status=(await f.request(base)).body;assert.equal(status.recent.length,1);assert.equal(status.recent[0].status,'accepted');
  assert.ok(!JSON.stringify(status).includes('PRIVATE_PROVIDER'));assert.ok(!messages[0].body.includes(call.from_number));
  const testInput={version:1,operationId:'11111111-1111-4111-8111-111111111111'};
  assert.equal((await f.request(base,'POST',testInput)).status,202);
  assert.equal((await f.request(base,'POST',testInput)).status,202);
  await f.operationNotifications.run();assert.equal(messages.length,2);assert.match(messages[1].body,/Switchboard: TEST:/);
});
