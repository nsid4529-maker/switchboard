import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../server.mjs';
import { Store } from '../src/store.mjs';
import { RetellProvider } from '../src/retell.mjs';

const password = 'brain-integration-test-password';
const key = 'brain-test-provider-key';
const note = (line, values = {}) => ({lineRevision:line.revision,title:'Weekend opening',category:'fact',content:'Saturday appointments are available.',source:'Operator-reviewed handbook',audience:'caller',status:'approved',...values});
const analysed = (agentId, id = 'knowledge-call', extra = {}) => ({event:'call_analyzed',call:{
  call_id:id,agent_id:agentId,call_type:'phone_call',direction:'inbound',call_status:'ended',
  from_number:'+447700900123',start_timestamp:Date.now()-60000,end_timestamp:Date.now()-1000,
  call_analysis:{custom_analysis_data:{knowledge_gap:'Does the business offer weekend storage?'}},...extra,
}});

async function fixture(t, options = {}) {
  const store = new Store(':memory:');
  const prepared = [], sent = [], calendarCalls = [];
  const verifier = new RetellProvider({apiKey:key});
  const provider = {
    prepare:async(profile,config)=>{prepared.push(structuredClone(profile));return {agentId:`brain-agent-${prepared.length}`,version:0,revision:profile.revision,webhookUrl:config.webhookUrl};},
    activate:async()=>{},createWebCall:async()=>({callId:'browser-brain-call',accessToken:'test-session-only'}),
    verifyWebhook:verifier.verifyWebhook.bind(verifier),...options.provider,
  };
  const smsSender = {configured:true,fromNumber:'+447700900001',send:async(to,body)=>{sent.push({to,body});return {providerId:'SM'+'a'.repeat(32),status:'accepted'};},delivery:async()=>({providerId:'SM'+'a'.repeat(32),status:'delivered'})};
  const app = createApp({store,provider,smsSender,calendar:{
    listCalendars:async()=>{calendarCalls.push('listCalendars');return [];},
    freeBusy:async()=>{calendarCalls.push('freeBusy');throw new Error('Unexpected calendar request.');},
    createEvent:async()=>{calendarCalls.push('createEvent');throw new Error('Unexpected calendar write.');},
  },env:{HOST:'127.0.0.1',RETELL_API_KEY:key,ADMIN_PASSWORD:password,PUBLIC_BASE_URL:'https://switchboard.example'}});
  t.after(async()=>{
    await Promise.all([app.sms.stop(),app.ownerAlerts.stop(),app.handoffNotes.stop()]);
    if(app.server.listening){app.server.closeAllConnections();await new Promise(resolve=>app.server.close(resolve));}
    store.close();
  });
  app.server.listen(0,'127.0.0.1');
  await once(app.server,'listening');
  const origin=`http://127.0.0.1:${app.server.address().port}`;
  let cookie='';
  async function request(path,method='GET',input,authenticated=true) {
    const response=await fetch(origin+path,{method,headers:{...(authenticated&&cookie?{Cookie:cookie}:{}),...(input===undefined?{}:{'Content-Type':'application/json'})},...(input===undefined?{}:{body:JSON.stringify(input)})});
    const body=(response.headers.get('content-type')||'').includes('application/json')?await response.json():await response.text();
    return {status:response.status,body,headers:response.headers};
  }
  async function login(){const result=await request('/api/login','POST',{password},false);assert.equal(result.status,200);cookie=result.headers.get('set-cookie').split(';')[0];}
  async function signed(path,input,valid=true){
    const raw=JSON.stringify(input), stamp=Date.now();
    const digest=createHmac('sha256',key).update(raw+stamp).digest('hex');
    const response=await fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json','x-retell-signature':valid?`v=${stamp},d=${digest}`:'invalid'},body:raw});
    return {status:response.status,body:await response.json()};
  }
  async function save(line,values={}){
    const result=await request(`/api/lines/${line.id}/brain/entries`,'POST',note(line,values));
    assert.equal(result.status,201);return result.body;
  }
  return {...app,provider,prepared,sent,calendarCalls,request,login,signed,save};
}

test('all client-brain reads, writes, history and private exports require administrator authentication', async t => {
  const f=await fixture(t);
  let line=f.store.lines()[0];
  const saved=f.brain.save(line.id,undefined,note(line,{content:'PRIVATE_BRAIN_MARKER',audience:'team'}));
  line=saved.line;
  f.store.setPrepared(line.id,{agentId:'auth-brain-agent',revision:line.revision,version:0});
  const call=f.store.recordCall(analysed('auth-brain-agent'));
  f.brain.observe(call,f.store.profileSnapshot('auth-brain-agent'));
  const prefix=`/api/lines/${line.id}/brain`;
  for(const [path,method,input] of [
    [prefix,'GET'],[prefix+'?query=PRIVATE_BRAIN_MARKER','GET'],[prefix+'/export','GET'],
    [prefix+'/entries','POST',note(line)],[prefix+`/entries/${saved.entry.id}`,'PUT',note(line,{revision:1})],
    [prefix+`/entries/${saved.entry.id}/history`,'GET'],[prefix+'/observations/knowledge-call/dismiss','POST',{revision:1}],
  ]) assert.equal((await f.request(path,method,input,false)).status,401);
  const publicStatus=await f.request('/api/status','GET',undefined,false);
  assert.equal(publicStatus.status,200);
  assert.doesNotMatch(JSON.stringify(publicStatus.body),/PRIVATE_BRAIN_MARKER|Weekend opening|knowledge-call/);
  await f.login();
  assert.equal((await f.request(prefix)).body.entries[0].content,'PRIVATE_BRAIN_MARKER');
  const exported=await f.request(prefix+'/export');
  assert.equal(exported.status,200);
  assert.match(exported.headers.get('content-type'),/^text\/markdown/);
  assert.match(exported.headers.get('content-disposition'),/attachment;/);
  assert.equal(exported.headers.get('cache-control'),'no-store');
  assert.match(exported.body,/PRIVATE_BRAIN_MARKER/);
  assert.doesNotMatch(exported.body,/Does the business offer weekend storage/);
  await f.request('/api/logout','POST',{});
  assert.equal((await f.request(prefix+'/export')).status,401);
});

test('brain entry history, edits and observation reviews cannot cross phone-line boundaries', async t => {
  const f=await fixture(t);await f.login();
  let [one,two]=f.store.lines();
  const saved=await f.save(one,{content:'ONLY_LINE_ONE_CAN_READ_THIS'});one=saved.line;
  const prepared=await f.request(`/api/lines/${one.id}/prepare`,'POST',{revision:one.revision});
  assert.equal(prepared.status,200);
  assert.equal((await f.signed('/api/webhooks/retell',analysed(prepared.body.line.prepared.agentId,'line-one-gap'))).status,200);
  const prefix=`/api/lines/${two.id}/brain`;
  assert.equal((await f.request(prefix+`/entries/${saved.entry.id}/history`)).status,404);
  assert.equal((await f.request(prefix+`/entries/${saved.entry.id}`,'PUT',note(two,{revision:saved.entry.revision,content:'Cross-line overwrite'}))).status,404);
  assert.equal((await f.request(prefix+'/observations/line-one-gap/dismiss','POST',{revision:1})).status,404);
  assert.equal((await f.request(prefix+'/entries','POST',note(two,{observationId:'line-one-gap',observationRevision:1}))).status,404);
  const other=await f.request(prefix+'?query=ONLY_LINE_ONE_CAN_READ_THIS');
  assert.deepEqual(other.body.entries,[]);assert.deepEqual(other.body.observations,[]);
  assert.equal(f.store.line(two.id).revision,two.revision);
  assert.equal(f.brain.observation(one.id,'line-one-gap').status,'pending');
  assert.doesNotMatch((await f.request(prefix+'/export')).body,/ONLY_LINE_ONE_CAN_READ_THIS/);
});

test('signed inbound call analysis creates one review observation and replays never approve or reopen it', async t => {
  const f=await fixture(t);await f.login();
  const line=f.store.lines()[0];
  const result=await f.request(`/api/lines/${line.id}/prepare`,'POST',{revision:line.revision});
  assert.equal(result.status,200);
  const agentId=result.body.line.prepared.agentId;
  const event=analysed(agentId);
  assert.equal((await f.signed('/api/webhooks/retell',event,false)).status,401);
  assert.equal(f.store.calls().length,0);
  assert.equal((await f.signed('/api/webhooks/retell',event)).status,200);
  const prefix=`/api/lines/${line.id}/brain`;
  let state=(await f.request(prefix)).body;
  assert.equal(state.counts.pending,1);assert.equal(state.entries.length,0);
  assert.equal(state.observations[0].content,'Does the business offer weekend storage?');
  assert.equal((await f.request(`/api/jobs/${event.call.call_id}`)).status,200);
  assert.equal((await f.signed('/api/webhooks/retell',analysed(agentId,event.call.call_id,{call_analysis:{custom_analysis_data:{knowledge_gap:'A changed replay must not overwrite review evidence.'}}}))).status,200);
  state=(await f.request(prefix)).body;
  assert.equal(state.counts.pending,1);assert.equal(state.observations[0].revision,1);
  assert.equal(state.observations[0].content,'Does the business offer weekend storage?');
  assert.equal((await f.request(prefix+`/observations/${event.call.call_id}/dismiss`,'POST',{revision:1})).status,200);
  assert.equal((await f.signed('/api/webhooks/retell',event)).status,200);
  assert.equal((await f.request(prefix)).body.counts.pending,0);
  assert.equal(f.brain.observation(line.id,event.call.call_id).status,'dismissed');
  for(const [id,extra] of [['outbound',{direction:'outbound'}],['browser',{call_type:'web_call'}],['no-direction',{direction:undefined}],['unknown-agent',{agent_id:'unassociated-agent'}]])
    assert.equal((await f.signed('/api/webhooks/retell',analysed(agentId,id,extra))).status,200);
  assert.equal(f.brain.list(line.id).counts.pending,0);
  assert.equal(f.brain.entries(line.id).length,0);
  assert.equal(f.store.line(line.id).revision,line.revision);
});

test('preparing locks knowledge edits and keeps the provider snapshot consistent with the saved revision', async t => {
  let release, started, captured;
  const gate=new Promise(resolve=>{release=resolve;});
  const ready=new Promise(resolve=>{started=resolve;});
  const f=await fixture(t,{provider:{prepare:async(profile,config)=>{captured=structuredClone(profile);started();await gate;return {agentId:'locked-brain-agent',version:0,revision:profile.revision,webhookUrl:config.webhookUrl};}}});
  await f.login();
  const saved=await f.save(f.store.lines()[0]);
  const line=saved.line;
  const pending=f.request(`/api/lines/${line.id}/prepare`,'POST',{revision:line.revision});
  await ready;
  try {
    assert.equal((await f.request(`/api/lines/${line.id}/brain/entries`,'POST',note(line,{title:'Racing note'}))).status,409);
    assert.equal((await f.request(`/api/lines/${line.id}/brain/entries/${saved.entry.id}`,'PUT',note(line,{revision:1,content:'Racing edit'}))).status,409);
    assert.equal(f.store.line(line.id).revision,line.revision);
  } finally {release();}
  assert.equal((await pending).status,200);
  assert.equal(captured.brain.revision,1);
  assert.equal(captured.brain.entries[0].content,saved.entry.content);
  const next=await f.save(f.store.line(line.id),{title:'Later note',content:'Added after preparation finished.'});
  assert.equal(next.line.brainRevision,2);
  assert.equal(f.store.profileSnapshot('locked-brain-agent').brain.revision,1);
  assert.equal(f.store.profileSnapshot('locked-brain-agent').brain.entries.length,1);
});

test('approved caller knowledge is frozen per agent while team notes, drafts and source labels stay private', async t => {
  const f=await fixture(t);await f.login();
  let line=f.store.lines()[0];line=f.store.update(line.id,{revision:line.revision,phoneNumber:'+442079460001'});
  const first=await f.save(line,{content:'Approved answer version one.',source:'PRIVATE_SOURCE_LABEL'});line=first.line;
  line=(await f.save(line,{title:'Team notes',content:'TEAM_ONLY_SECRET',audience:'team'})).line;
  line=(await f.save(line,{title:'Draft note',content:'UNAPPROVED_DRAFT_SECRET',status:'draft'})).line;
  const activated=await f.request(`/api/lines/${line.id}/activate`,'POST',{revision:line.revision});
  assert.equal(activated.status,200);line=activated.body.line;
  const live=structuredClone(line.live), oldAgent=line.live.agentId;
  assert.equal(f.prepared[0].brain.entries.length,1);
  assert.equal(f.prepared[0].brain.entries[0].content,'Approved answer version one.');
  assert.doesNotMatch(JSON.stringify(f.prepared[0].brain),/TEAM_ONLY_SECRET|UNAPPROVED_DRAFT_SECRET|PRIVATE_SOURCE_LABEL/);
  const edited=await f.request(`/api/lines/${line.id}/brain/entries/${first.entry.id}`,'PUT',note(line,{revision:first.entry.revision,content:'Approved answer version two.'}));
  assert.equal(edited.status,200);assert.deepEqual(edited.body.line.live,live);
  assert.equal(f.store.profileSnapshot(oldAgent).brain.entries[0].content,'Approved answer version one.');
  const newPrepared=await f.request(`/api/lines/${line.id}/prepare`,'POST',{revision:edited.body.line.revision});
  assert.equal(newPrepared.status,200);
  assert.equal(f.prepared[1].brain.entries[0].content,'Approved answer version two.');
  assert.deepEqual(newPrepared.body.line.live,live);
  const history=await f.request(`/api/lines/${line.id}/brain/entries/${first.entry.id}/history`);
  assert.equal(history.body.history.length,2);
  assert.equal(history.body.history[1].content,'Approved answer version one.');
  const listed=(await f.request('/api/lines')).body.lines;
  assert.doesNotMatch(JSON.stringify(listed),/TEAM_ONLY_SECRET|UNAPPROVED_DRAFT_SECRET|PRIVATE_SOURCE_LABEL|Approved answer version/);
});

test('browser testing receives approved knowledge but cannot use calendar, transfer or SMS capabilities', async t => {
  const f=await fixture(t);await f.login();
  const saved=await f.save(f.store.lines()[0]);
  let line=f.store.update(saved.line.id,{revision:saved.line.revision,smsEnabled:true,ownerAlertNumber:'+447700900555',escalationPhone:'+447700900777',bookingEnabled:true,bookingCalendarId:'calendar-test',approvedBookingEnabled:true});
  const started=await f.request(`/api/lines/${line.id}/web-call`,'POST',{revision:line.revision});
  assert.equal(started.status,200);
  line=f.store.line(line.id);
  const agentId=line.testPrepared.agentId;
  assert.equal(f.prepared[0].brain.entries[0].content,saved.entry.content);
  for(const name of ['smsEnabled','bookingEnabled','approvedBookingEnabled']) assert.equal(f.prepared[0][name],false);
  assert.equal(f.prepared[0].escalationPhone,'');
  const snapshot=f.store.profileSnapshot(agentId);
  assert.equal(snapshot.brain.entries[0].content,saved.entry.content);
  assert.equal(snapshot.ownerAlertNumber,'');assert.equal(snapshot.smsEnabled,false);
  assert.equal(snapshot.bookingEnabled,false);assert.equal(snapshot.approvedBookingEnabled,false);
  for(const [path,name] of [['/api/tools/calendar/availability','check_availability'],['/api/tools/calendar/book','book_appointment'],['/api/tools/approved-jobs/book','book_approved_job']]){
    const call={call_id:'browser-brain-call',agent_id:agentId,call_type:'web_call',call_status:'ongoing'};
    assert.equal((await f.signed(path,{name,call,args:{}})).status,400);
    assert.equal((await f.signed(path,{name,call:{...call,call_type:'phone_call'},args:{}})).status,403);
  }
  const event=analysed(agentId,'browser-brain-call',{call_type:'web_call',call_analysis:{custom_analysis_data:{knowledge_gap:'Browser question',sms_consent:true,sms_number:'+447700900123',sms_topic:'opening hours',call_outcome:'needs_callback'}}});
  assert.equal((await f.signed('/api/webhooks/retell',event)).status,200);
  await Promise.all([f.sms.run(),f.ownerAlerts.run(),f.handoffNotes.run()]);
  assert.equal(f.sent.length,0);assert.equal(f.calendarCalls.length,0);
  assert.equal(f.brain.list(line.id).counts.pending,0);
  assert.equal(line.live,null);
});
