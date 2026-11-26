import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {TwilioSms, SmsService, summaryText} from '../src/sms.mjs';

const sid = `SM${'1'.repeat(32)}`;
const number = '+447700900123';
function fixture(t, overrides = {}, automaticTestNumber = '') {
  let time = Date.parse('2026-11-24T12:00:00Z'), sends = 0;
  const store = new Store(':memory:');
  let line = store.lines()[0];
  line = store.update(line.id,{revision:line.revision,smsEnabled:true,businessName:'Example Services'});
  store.setPrepared(line.id,{agentId:'sms-agent',revision:line.revision});
  const sender = {configured:true, send:async () => { sends++; return {providerId:sid,status:'accepted'}; }, delivery:async () => ({providerId:sid,status:'delivered'}), ...overrides};
  const args = {db:store.db,sender,booking:{getBooking:()=>null},approvedJobs:{getForCall:()=>[]},automaticTestNumber,now:()=>time};
  const sms = new SmsService(args);
  t.after(async () => {await sms.stop(); store.close();});
  function call(fields = {}, data = {}) {
    return store.recordCall({event:'call_analyzed',call:{call_id:`call_${store.calls().length}`,agent_id:'sms-agent',call_type:'phone_call',direction:'inbound',from_number:number,end_timestamp:time,call_analysis:{call_summary:'Private internal review note must not be texted.',custom_analysis_data:{sms_consent:true,sms_number:number,sms_topic:'a consultation next Tuesday',sms_follow_up:true,...fields}},...data}});
  }
  return {sms,store,args,sender,line,call,sends:()=>sends,advance:ms=>{time+=ms;}};
}

test('SMS requires final boolean consent, matching incoming supported mobile and a recent inbound telephone call', async t => {
  const f = fixture(t);
  const cases = [
    [{sms_consent:false},{}], [{sms_consent:'true'},{}], [{sms_consent:undefined},{}],
    [{sms_number:'+447700900124'},{}], [{sms_number:'07700900123'},{}],
    [{sms_number:'+442079460123'},{from_number:'+442079460123'}],
    [{sms_number:'+447000900123'},{from_number:'+447000900123'}],
    [{},{call_type:'web_call'}], [{},{direction:'outbound'}], [{},{direction:undefined}],
    [{},{end_timestamp:Date.parse('2026-11-24T10:00:00Z')}], [{},{end_timestamp:undefined}],
  ];
  for (const [fields,data] of cases) assert.equal(f.sms.enqueue(f.call(fields,data),f.line).status,'skipped');
  assert.equal(f.sms.enqueue(f.call(),{...f.line,smsEnabled:false}),null);
  assert.equal(f.sms.enqueue(f.call(),null),null);
  await f.sms.run(); assert.equal(f.sends(),0);
});

test('analysed call is sent once across webhook replays and concurrent workers; acceptance is not delivery', async t => {
  const f = fixture(t), call = f.call();
  const queued = f.sms.enqueue(call,f.line);
  assert.equal(queued.status,'pending');
  assert.match(queued.body,/You asked about: a consultation next Tuesday/);
  assert.match(queued.body,/still needs confirmation/);
  assert.doesNotMatch(queued.body,/Private internal/);
  await Promise.all([f.sms.run(),f.sms.run()]);
  assert.equal(f.sends(),1); assert.equal(f.sms.get(call.id).status,'accepted');
  f.sms.enqueue(call,f.line); await f.sms.run(); assert.equal(f.sends(),1);
  f.advance(31000); await f.sms.run(); assert.equal(f.sms.get(call.id).status,'delivered');
  f.sms.enqueue(call,f.line); f.advance(61000); await f.sms.run(); assert.equal(f.sends(),1);
});

test('pre-authorised test mobile gets one automatic recap without spoken consent or a model-supplied destination', async t => {
  const sent = [];
  const f = fixture(t, {send:async (to, body) => {sent.push({to,body}); return {providerId:sid,status:'accepted'};}}, number);
  const call = f.call({sms_consent:false,sms_number:'+447700900124'});
  assert.equal(f.sms.enqueue(call,f.line).status,'pending');
  await f.sms.run();
  assert.equal(sent.length,1); assert.equal(sent[0].to,number);
  assert.match(sent[0].body,/You asked about: a consultation next Tuesday/);
  assert.match(sent[0].body,/Reply STOP to unsubscribe/);
  f.sms.enqueue(call,f.line); await f.sms.run(); assert.equal(sent.length,1);
  assert.equal(f.sms.enqueue(f.call({sms_consent:undefined,sms_number:undefined}),f.line).status,'pending');
});

test('automatic test mode respects refusal and retains caller, browser, time and sender boundaries', async t => {
  const f = fixture(t, {}, number);
  for (const [fields,data] of [
    [{sms_opt_out:true},{}],
    [{sms_consent:false,sms_number:number},{from_number:'+447700900124'}],
    [{sms_consent:false},{call_type:'web_call'}], [{sms_consent:false},{direction:'outbound'}],
    [{sms_consent:false},{from_number:''}],
    [{sms_consent:false},{end_timestamp:Date.parse('2026-11-24T10:00:00Z')}],
  ]) assert.equal(f.sms.enqueue(f.call(fields,data),f.line).status,'skipped');
  assert.equal(f.sms.enqueue(f.call({sms_consent:false}),{...f.line,smsEnabled:false}),null);
  f.sender.configured=false;
  assert.equal(f.sms.enqueue(f.call({sms_consent:false}),f.line).status,'skipped');
  f.sender.configured=true; await f.sms.run(); assert.equal(f.sends(),0);
  assert.throws(()=>new SmsService({...f.args,automaticTestNumber:'+442079460123'}),/SMS_AUTOMATIC_TEST_NUMBER/);
});

test('turning on automatic summaries never resends an earlier skipped call', async t => {
  const f = fixture(t), call = f.call({sms_consent:false});
  assert.equal(f.sms.enqueue(call,f.line).status,'skipped');
  const automatic = new SmsService({...f.args,automaticTestNumber:number});
  assert.equal(automatic.enqueue(call,f.line).status,'skipped');
  await automatic.run(); assert.equal(f.sends(),0);
});

test('missing sender, delayed queue and restart do not cause stale or duplicate texts', async t => {
  const f = fixture(t), unavailable = f.call();
  f.sender.configured = false;
  assert.equal(f.sms.enqueue(unavailable,f.line).status,'skipped');
  f.sender.configured = true;
  assert.equal(f.sms.enqueue(unavailable,f.line).status,'skipped');
  const stale = f.call(); f.sms.enqueue(stale,f.line); f.advance(16*60000); await f.sms.run();
  assert.equal(f.sms.get(stale.id).status,'skipped'); assert.equal(f.sends(),0);
  const interrupted = f.call(); f.sms.enqueue(interrupted,f.line);
  f.store.db.prepare("UPDATE sms_outbox SET status='sending' WHERE call_id=?").run(interrupted.id);
  const restarted = new SmsService(f.args);
  assert.equal(restarted.get(interrupted.id).status,'unknown');
  await restarted.run(); assert.equal(f.sends(),0);
});

test('definite rejection and uncertain network results are never automatically sent again', async t => {
  for (const definite of [true,false]) {
    const f = fixture(t,{send:async () => {throw Object.assign(new Error('failure'),definite ? {definite:true} : {});}});
    const call = f.call(); f.sms.enqueue(call,f.line); await f.sms.run();
    assert.equal(f.sms.get(call.id).status,definite ? 'failed' : 'unknown');
    let retried = false; f.sender.send=async () => {retried=true;};
    f.advance(60000); f.sms.enqueue(call,f.line); await f.sms.run(); assert.equal(retried,false);
  }
});

test('pending sends take priority over older delivery polls and expiry stays tied to call end', async t => {
  const f = fixture(t);
  for (let i=0;i<10;i++) f.sms.enqueue(f.call(),f.line);
  await f.sms.run(); assert.equal(f.sends(),10);
  f.advance(31000);
  const fresh=f.call(); f.sms.enqueue(fresh,f.line); await f.sms.run();
  assert.equal(f.sms.get(fresh.id).status,'accepted'); assert.equal(f.sends(),11);
  const old=f.call({}, {end_timestamp:Date.parse('2026-11-24T11:47:00Z')});
  f.sms.enqueue(old,f.line); f.advance(3*60000); await f.sms.run();
  assert.equal(f.sms.get(old.id).status,'skipped'); assert.equal(f.sends(),11);
});

test('delivery checks may retry without re-sending and expire to an honest unknown state', async t => {
  const f = fixture(t,{delivery:async () => {throw new Error('provider offline');}}), call = f.call();
  f.sms.enqueue(call,f.line); await f.sms.run(); f.advance(31000); await f.sms.run();
  assert.equal(f.sms.get(call.id).status,'accepted'); assert.equal(f.sends(),1);
  f.advance(24*3600000); await f.sms.run(); assert.equal(f.sms.get(call.id).status,'unknown'); assert.equal(f.sends(),1);
});

test('only database-confirmed bookings produce confirmation; model claims and other calls do not', () => {
  const profile = {businessName:'Example Services',timezone:'Europe/London'};
  const call = {id:'call-a',analysis:{custom_analysis_data:{sms_topic:'a confirmed booking for £50',sms_follow_up:true,booking_confirmed:true}}};
  const noBooking = summaryText(call,profile,null,[{bookingCallId:'other-call',status:'confirmed'}]);
  assert.doesNotMatch(noBooking,/Confirmed:|£50|a confirmed booking/); assert.match(noBooking,/needs confirmation/);
  assert.match(summaryText(call,profile,{status:'pending'}),/Booking not confirmed/);
  const text = summaryText(call,profile,{status:'confirmed',eventId:'verified-ref',service:'Consultation',start:'2026-11-25T14:00:00Z',timezone:'Europe/London'});
  assert.match(text,/Confirmed: Consultation, 25 Nov 2026, 14:00 GMT/); assert.match(text,/Ref: verified-ref/);
  assert.doesNotMatch(text,/£50/);
  const noFollowUp = summaryText({analysis:{custom_analysis_data:{sms_topic:'opening hours'}}},profile,null);
  assert.match(noFollowUp,/opening hours/); assert.doesNotMatch(noFollowUp,/team to review/);
});

test('Twilio uses form encoding and server credentials; polls receipt instead of claiming delivery', async () => {
  const requests=[];
  const provider = new TwilioSms({accountSid:`AC${'a'.repeat(32)}`,authToken:'server-secret',fromNumber:'+447700900999',fetchImpl:async(url,options)=>{
    requests.push({url,options}); return new Response(JSON.stringify({sid,status:options.method === 'POST' ? 'queued' : 'delivered'}));
  }});
  const result=await provider.send(number,'Example & details + next steps');
  assert.equal(result.status,'accepted');
  const body = new URLSearchParams(requests[0].options.body);
  assert.equal(body.get('To'),number); assert.equal(body.get('From'),'+447700900999');
  assert.equal(body.get('Body'),'Example & details + next steps'); assert.equal(body.get('ValidityPeriod'),'300');
  assert.equal(body.has('AuthToken'),false); assert.equal(requests[0].options.redirect,'error');
  assert.equal((await provider.delivery(sid)).status,'delivered');
  assert.match(requests[1].url,new RegExp(`/Messages/${sid}\\.json$`));
  assert.equal(requests[1].options.method,'GET');
  assert.throws(()=>provider.send('+442079460000','Summary'),/Invalid SMS/);
});

test('Twilio errors distinguish definite rejection from uncertain transmission without leaking responses', async () => {
  const options={accountSid:`AC${'a'.repeat(32)}`,authToken:'secret',fromNumber:'+447700900999'};
  for (const code of [400,401,429,500,503]) {
    const provider=new TwilioSms({...options,fetchImpl:async()=>new Response('private recipient and provider details',{status:code})});
    await assert.rejects(provider.send(number,'Summary'),error=>error.definite === (code<500) && !error.message.includes('private recipient'));
  }
  for (const fetchImpl of [async()=>{throw new Error('secret network error');},async()=>new Response('invalid'),async()=>new Response(JSON.stringify({sid:'bad',status:'delivered'}))]) {
    await assert.rejects(new TwilioSms({...options,fetchImpl}).send(number,'Summary'),error=>!error.definite && !error.message.includes('secret'));
  }
  assert.equal(new TwilioSms({...options,accountSid:'invalid'}).configured,false);
});

test('legacy automatic test authorisation does not grant consent on company-owned lines',async t=>{
 const f=fixture(t,{},number),profile={...f.line,companyId:'company-a'};
 assert.equal(f.sms.enqueue(f.call({sms_consent:false}),profile).status,'skipped');
 assert.equal(f.sms.enqueue(f.call({sms_consent:true}),profile).status,'pending');
 await f.sms.run();assert.equal(f.sends(),1);
});
