import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {GoogleConnection} from '../src/google-auth.mjs';
import {EmailService,MailSender,validEmail} from '../src/email.mjs';
import {buildTools,buildPrompt} from '../src/conversation.mjs';
import {Operations} from '../src/operations.mjs';
function fixture(t,mode='simulated') {
 const store=new Store(':memory:');t.after(()=>store.close());const line=store.create({emailMode:mode,emailInformation:'Approved public information.'});store.setPrepared(line.id,{agentId:'agent-email',revision:1,version:0});
 const sent=[];let booking=null;const sender={configured:true,bindingId:'test-mailbox',send:async item=>{sent.push(item);return {status:'accepted',providerId:'receipt'};}};
 const mail=new EmailService({store,mailboxFor:()=>({sender}),calendarFor:()=>({booking:{getBooking:()=>booking},approvedJobs:{getForCall:()=>[]}})});
 const call={call_id:'call-email',agent_id:'agent-email',call_type:'phone_call',direction:'inbound',call_status:'ongoing'},args={cancel:false,confirmed:true,email:'caller@example.com',kind:'information'};
 const ended={id:call.call_id,agentId:call.agent_id,lineId:line.id,status:'analysed',endedAt:new Date().toISOString(),analysis:{custom_analysis_data:{email_topic:'heating options'}}};
 return {store,line,mail,call,args,ended,sent,sender,setBooking:b=>{booking=b;}};
}
test('email rejects injection, multiple recipients, malformed addresses and unconfirmed requests',t=>{
 for(const address of ['a@example.com\r\nBcc: b@example.com','a@example.com,b@example.com','Name <a@example.com>','a@localhost','a..b@example.com'])assert.equal(validEmail(address),false);
 assert.equal(validEmail('a+tag@example.co.uk'),true);const f=fixture(t);assert.throws(()=>f.mail.request(f.call,{...f.args,confirmed:false}),/permission/);assert.throws(()=>f.mail.request({...f.call,call_type:'web_call'},f.args),/telephone/);
});
test('simulated requests are idempotent previews and never contact a provider',async t=>{
 const f=fixture(t);const result=f.mail.request(f.call,f.args);assert.equal(result.status,'simulated_request');assert.deepEqual(f.mail.request(f.call,f.args),result);assert.equal(f.sent.length,0);
 f.mail.enqueue(f.ended,f.line);await f.mail.run();assert.equal(f.mail.get(f.call.call_id).status,'simulated');assert.equal(f.mail.get(f.call.call_id).body,f.line.emailInformation);assert.equal(f.sent.length,0);
});
test('live sends wait for analysis and accept once without claiming delivery',async t=>{
 const f=fixture(t,'live');f.mail.request(f.call,f.args);f.mail.enqueue({...f.ended,status:'ended'},f.line);await f.mail.run();assert.equal(f.sent.length,0);
 f.mail.enqueue(f.ended,f.line);await Promise.all([f.mail.run(),f.mail.run()]);f.mail.enqueue(f.ended,f.line);await f.mail.run();assert.equal(f.sent.length,1);assert.equal(f.mail.get(f.call.call_id).status,'accepted');assert.match(f.mail.get(f.call.call_id).reason,/not confirmed/);
});
test('withdrawal, changed settings, missing mailbox and missing appointment prevent sending',async t=>{
 const f=fixture(t,'live');f.sender.configured=false;assert.throws(()=>f.mail.request(f.call,f.args),/not connected/);f.sender.configured=true;
 f.mail.request(f.call,f.args);f.mail.request(f.call,{cancel:true});f.mail.enqueue(f.ended,f.line);await f.mail.run();assert.equal(f.sent.length,0);assert.equal(f.mail.get(f.call.call_id).to,'');
 f.mail.request({...f.call,call_id:'second'},{...f.args,kind:'appointment'});f.mail.enqueue({...f.ended,id:'second'},f.line);await f.mail.run();assert.equal(f.mail.get('second').status,'skipped');
 f.mail.request({...f.call,call_id:'third'},f.args);f.mail.enqueue({...f.ended,id:'third'},f.line);f.store.update(f.line.id,{revision:1,emailMode:'disabled'});await f.mail.run();assert.equal(f.mail.get('third').status,'skipped');assert.equal(f.sent.length,0);
});
test('uncertain sends are never retried, including after restart',async t=>{
 const f=fixture(t,'live');f.sender.send=async()=>{f.sent.push('attempt');throw Error('timeout');};f.mail.request(f.call,f.args);f.mail.enqueue(f.ended,f.line);await f.mail.run();await f.mail.run();assert.equal(f.sent.length,1);assert.equal(f.mail.get(f.call.call_id).status,'unknown');
 f.mail.write({...f.mail.get(f.call.call_id),status:'sending'});const again=new EmailService({store:f.store,mailboxFor:()=>({sender:f.sender}),calendarFor:()=>null});await again.run();assert.equal(again.get(f.call.call_id).status,'unknown');assert.equal(f.sent.length,1);
});
test('missing call analysis expires after restart, alerts the owning line, and late analysis cannot send',async t=>{
 const f=fixture(t,'live');let clock=Date.now();f.mail.now=()=>clock;
 f.mail.request(f.call,f.args);
 const again=new EmailService({store:f.store,now:()=>clock,mailboxFor:()=>({sender:f.sender}),calendarFor:()=>{throw Error('Must not render expired email');}});
 clock+=29*60000;await again.run();assert.equal(again.get(f.call.call_id).status,'requested');
 clock+=60000;await again.run();assert.equal(again.get(f.call.call_id).status,'failed');
 const operations=new Operations({store:f.store,now:()=>clock});
 assert.equal(operations.refreshOutboxes(f.line.id)[0].code,'email_failed');
 assert.equal(operations.refreshOutboxes(f.line.id)[0].occurrences,1);
 const other=f.store.create({});assert.deepEqual(operations.refreshOutboxes(other.id),[]);
 again.enqueue({...f.ended,endedAt:new Date(clock).toISOString()},f.line);await again.run();
 assert.equal(again.get(f.call.call_id).status,'failed');assert.equal(f.sent.length,0);
});
test('late analysis cannot revive a request before the expiry worker runs',t=>{
 const f=fixture(t,'live');let clock=Date.now();f.mail.now=()=>clock;f.mail.request(f.call,f.args);
 clock+=31*60000;f.mail.enqueue({...f.ended,endedAt:new Date(clock).toISOString()},f.line);
 assert.equal(f.mail.get(f.call.call_id).status,'failed');assert.equal(f.sent.length,0);
});
test('withdrawal before hangup cancels the request; an ended call cannot falsely claim a pending send was recalled',async t=>{
 const f=fixture(t,'live');f.mail.request(f.call,f.args);
 assert.equal(f.mail.request(f.call,{cancel:true}).status,'cancelled');
 assert.equal(f.mail.get(f.call.call_id).status,'cancelled');assert.equal(f.mail.get(f.call.call_id).to,'');
 f.mail.enqueue(f.ended,f.line);await f.mail.run();assert.equal(f.sent.length,0);
 const call={...f.call,call_id:'already-ended'},ended={...f.ended,id:call.call_id};
 f.mail.request(call,f.args);
 f.store.recordCall({event:'call_analyzed',call:{...call,call_status:'ended',end_timestamp:Date.now()}});
 f.mail.enqueue(ended,f.line);assert.equal(f.mail.get(call.call_id).status,'pending');
 assert.throws(()=>f.mail.request(call,{cancel:true}),error=>error.status===403 && /ended/.test(error.message));
 assert.equal(f.mail.get(call.call_id).status,'pending');
});
test('call ownership and persisted recipient rate limits are enforced',t=>{
 const f=fixture(t);f.mail.request(f.call,f.args);const other=f.store.create({emailMode:'simulated'});f.store.setPrepared(other.id,{agentId:'other-agent',revision:1,version:0});assert.throws(()=>f.mail.request({...f.call,agent_id:'other-agent'},f.args),/another call or company/);assert.equal(f.mail.list(other.id).length,0);
 for(let i=0;i<2;i++)f.mail.request({...f.call,call_id:'extra-'+i},f.args);assert.throws(()=>f.mail.request({...f.call,call_id:'fourth'},f.args),/limited/);
});
test('appointment email uses a confirmed stored event, not model-written confirmation',async t=>{
 const f=fixture(t);f.setBooking({status:'confirmed',eventId:'event-123',start:Date.parse('2026-12-01T14:00:00Z'),service:'Demo consultation'});f.mail.request(f.call,{...f.args,kind:'appointment'});f.mail.enqueue(f.ended,f.line);await f.mail.run();assert.match(f.mail.get(f.call.call_id).body,/event-123/);assert.match(f.mail.get(f.call.call_id).body,/14:00/);
});
test('mail OAuth isolates email, calendar and company tokens',t=>{
 const store=new Store(':memory:');t.after(()=>store.close());const config={db:store.db,clientId:'id',clientSecret:'secret',redirectUri:'https://example.com/api/email/oauth/callback',scope:'one'};
 for(const provider of ['google','microsoft']){const mail=new GoogleConnection({...config,provider,service:'email'}),calendar=new GoogleConnection({...config,provider}),other=new GoogleConnection({...config,provider,service:'email',scope:'two'});mail.storeRefreshToken('mail-secret');assert.equal(mail.refreshToken(),'mail-secret');assert.equal(calendar.connected,false);assert.equal(other.connected,false);calendar.storeRefreshToken('calendar-secret');mail.disconnect();assert.equal(calendar.connected,true);assert.ok(mail.scopes.every(s=>!/calendar/i.test(s)));}
});
test('Gmail and Microsoft adapters restrict recipients and return accepted',async()=>{
 for(const provider of ['google','microsoft']){const requests=[];const connection={connected:true,generation:0,provider,scopes:[],clientId:'id',clientSecret:'secret',tokenUrl:'https://tokens.example',refreshToken:()=> 'refresh'};const sender=new MailSender(connection,{fetchImpl:async(url,options)=>{requests.push({url,options});return requests.length===1?Response.json({access_token:'access'}):provider==='google'?Response.json({id:'gmail-id'}):new Response(null,{status:202});}});assert.equal((await sender.send({to:'caller@example.com',subject:'Information',body:'Approved text'})).status,'accepted');const sent=JSON.parse(requests[1].options.body);if(provider==='google')assert.match(Buffer.from(sent.raw,'base64url').toString(),/To: caller@example.com/);else assert.deepEqual(sent.message.toRecipients,[{emailAddress:{address:'caller@example.com'}}]);}
});
test('prompt and tool enforce explicit request execution; disabled agents omit email tools',t=>{
 const f=fixture(t);assert.ok(buildTools(f.line,'https://example.com/webhook').some(t=>t.name==='request_email'));assert.match(buildPrompt(f.line),/Immediately execute request_email/);assert.match(buildPrompt(f.line),/simulated_request means demo preview only/);assert.ok(!buildTools({...f.line,emailMode:'disabled'},'https://example.com').some(t=>t.name==='request_email'));
});

test('queued mail cannot switch sender after a mailbox reconnect',async t=>{
 const f=fixture(t,'live');f.mail.request(f.call,f.args);f.mail.enqueue(f.ended,f.line);f.sender.bindingId='replacement-mailbox';await f.mail.run();assert.equal(f.sent.length,0);assert.equal(f.mail.get(f.call.call_id).status,'skipped');
});
test('mailbox identity survives token refresh and restart but changes on reconnect',t=>{
 const store=new Store(':memory:');t.after(()=>store.close());const config={db:store.db,clientId:'fixture',clientSecret:'fixture-secret',service:'email',redirectUri:'https://example.test/callback'};
 const first=new GoogleConnection(config);first.storeRefreshToken('first-token');const identity=first.bindingId;assert.ok(identity);first.storeRefreshToken('rotated-token');assert.equal(first.bindingId,identity);
 const restored=new GoogleConnection(config);assert.equal(restored.bindingId,identity);restored.disconnect();restored.storeRefreshToken('replacement-token');assert.notEqual(restored.bindingId,identity);
});
