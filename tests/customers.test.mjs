import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { CustomerRecords, parseCustomerImport } from '../src/customers.mjs';
import { buildTools, buildPrompt } from '../src/conversation.mjs';
import { BookingService } from '../src/calendar.mjs';

function fixture(t) {
  const store=new Store(':memory:',{seed:false}); t.after(()=>store.close());
  const messages=[]; let clock=Date.parse('2026-11-25T10:00:00Z');
  const sender={configured:true,send:async(to,body)=>{messages.push({to,body});return {status:'accepted'};}};
  new BookingService({db:store.db,calendar:{}});
  const service=new CustomerRecords({store,sender,baseUrl:'https://switchboard.example',now:()=>clock});
  const fields=[{key:'name',source:'Full name',label:'Name',readable:true,writable:false},{key:'preference',source:'Contact preference',label:'Contact preference',readable:true,writable:true},{key:'internal',source:'Private',label:'Internal note',readable:false,writable:false}];
  const makeLine=(name='Client A')=>store.create({businessName:name,customerRecordsEnabled:true,customerCreateEnabled:true,customerReferenceColumn:'Ref',customerPhoneColumn:'Mobile',customerFields:fields});
  const a=makeLine(),b=makeLine('Client B');
  const prepare=(line,id)=>store.setPrepared(line.id,{agentId:id,revision:line.revision,version:0});
  prepare(a,'agent-a');prepare(b,'agent-b');
  const call=(id='call-a',agent='agent-a')=>({call_id:id,agent_id:agent,call_type:'phone_call',direction:'inbound',call_status:'ongoing',from_number:'+447700900123'});
  const data=JSON.stringify([{'Ref':'REF-001','Mobile':'+447700900123','Full name':'Alex Example','Contact preference':'Morning','Private':'Private price floor'}]);
  const input={format:'json',data,revision:a.revision};
  const preview=service.import(a.id,input); service.import(a.id,{...input,confirmed:true,digest:preview.digest});
  const token=()=>messages.at(-1)?.body.match(/\/verify#([a-f0-9]{64})/)?.[1];
  const verify=async(c=call())=>{await service.requestAccess(c,{mode:'existing',customerReference:'REF-001',confirmed:true});service.approval(token(),true);return c;};
  return {store,service,sender,messages,a,b,fields,call,input,token,verify,prepare,advance:ms=>{clock+=ms;}};
}

test('CSV/JSON imports parse quoted text and reject malformed, nested or unsafe data',()=>{
  assert.deepEqual(parseCustomerImport('csv','Ref,Note\r\n001,"hello,\nworld ""quoted"""\r\n'),[{Ref:'001',Note:'hello,\nworld "quoted"'}]);
  assert.deepEqual(parseCustomerImport('json','[{"n":12,"active":false}]'),[{n:'12',active:'false'}]);
  for(const data of ['a,a\nx,y','a,b\nx','a\n"unclosed','a\n"x"z']) assert.throws(()=>parseCustomerImport('csv',data));
  for(const data of ['[]','{}','[{"x":{}}]','[{"__proto__":"bad"}]','[{"x":null}]']) assert.throws(()=>parseCustomerImport('json',data));
  assert.throws(()=>parseCustomerImport('json','x'.repeat(180001)));
});

test('imports require exact reviewed preview; duplicates and reimports never overwrite changes',t=>{
  const f=fixture(t); const next={...f.input,data:f.input.data.replaceAll('REF-001','REF-002').replaceAll('+447700900123','+447700900124')};
  const p=f.service.import(f.a.id,next);
  assert.equal(p.count,1);assert.equal(f.service.count(f.a.id),1);assert.doesNotMatch(JSON.stringify(p),/447700900124/);
  assert.throws(()=>f.service.import(f.a.id,{...next,confirmed:true,digest:'bad'}),/Preview/);
  assert.throws(()=>f.service.import(f.a.id,{...next,data:next.data.replace('Morning','Evening'),confirmed:true,digest:p.digest}),/Preview/);
  f.service.import(f.a.id,{...next,confirmed:true,digest:p.digest});assert.equal(f.service.count(f.a.id),2);
  assert.throws(()=>f.service.import(f.a.id,f.input),/already exists/);
  assert.throws(()=>f.service.validateConfig(f.a,{customerPhoneColumn:'Something else'}),/mapping/);
  f.service.validateConfig(f.a,{customerFields:f.fields.map(x=>({...x,writable:false}))});
});

test('private records stay hidden until explicit SMS-link approval; token never reaches tools or database',async t=>{
  const f=fixture(t), c=f.call();
  assert.equal(f.service.read(c).status,'pending');
  assert.throws(()=>f.service.save(c,{confirmed:true,version:1,changes:{preference:'Evening'}}),/not verified/);
  const result=await f.service.requestAccess(c,{mode:'existing',customerReference:'REF-001',confirmed:true});
  assert.equal(result.status,'pending');assert.equal(f.messages.length,1);assert.equal(f.messages[0].to,'+447700900123');
  assert.doesNotMatch(JSON.stringify(result),/Alex|447700|REF-001|[a-f0-9]{64}/);
  const token=f.token();assert.ok(token);assert.ok(!JSON.stringify(f.store.db.prepare('SELECT * FROM customer_access').all()).includes(token));
  const review=f.service.approval(token); assert.equal(review.businessName,'Client A');assert.doesNotMatch(JSON.stringify(review),/Private price floor|Alex/);
  assert.equal(f.service.read(c).status,'pending','opening link is not approval');
  f.service.approval(token,true); assert.throws(()=>f.service.approval(token,true),/invalid|used/);
  const record=f.service.read(c); assert.equal(record.fields.name,'Alex Example');assert.equal(record.fields.internal,undefined);assert.deepEqual(record.writableFields,['preference']);
});

test('verification isolates clients, agents, calls and ended/browser/outbound calls',async t=>{
  const f=fixture(t),c=await f.verify();
  assert.throws(()=>f.service.read({...c,agent_id:'agent-b'}),/different/);
  assert.equal(f.service.read(f.call('other')).status,'pending');
  for(const changed of [{call_type:'web_call'},{direction:'outbound'},{call_status:'ended'}]) assert.throws(()=>f.service.read({...c,...changed}),/ongoing/);
  f.service.endCall(c.call_id);assert.equal(f.service.read(c).status,'pending');assert.throws(()=>f.service.save(c,{confirmed:true,version:1,changes:{preference:'x'}}),/not verified/);
});

test('links expire, grants expire, contact changes invalidate approval and retries do not resend',async t=>{
  const f=fixture(t);const args={mode:'existing',customerReference:'REF-001',confirmed:true};
  await f.service.requestAccess(f.call(),args);const token=f.token();await f.service.requestAccess(f.call(),args);assert.equal(f.messages.length,1);
  f.advance(300001);assert.throws(()=>f.service.approval(token,true),/expired/);
  await f.verify(f.call('new-call'));f.advance(600001);assert.equal(f.service.read(f.call('new-call')).status,'pending');
  await f.service.requestAccess(f.call('contact-change'),args);
  const changedToken=f.token();f.store.db.prepare('UPDATE customer_records SET phone=? WHERE line_id=?').run('+447700900125',f.a.id);
  assert.throws(()=>f.service.approval(changedToken,true),/contact changed/);
});

test('unknown references look pending, one candidate is pinned, rate limits survive service re-creation',async t=>{
  const f=fixture(t),args={mode:'existing',customerReference:'MISSING',confirmed:true};
  const missing=await f.service.requestAccess(f.call(),args);assert.equal(f.messages.length,0);
  assert.deepEqual(await f.service.requestAccess(f.call(),{...args,customerReference:'REF-001'}),missing);assert.equal(f.messages.length,0);
  for(let i=0;i<4;i++) await f.service.requestAccess(f.call('rate-'+i),{...args,customerReference:'REF-001'});
  assert.equal(f.messages.length,3);
  const next=new CustomerRecords({store:f.store,sender:f.sender,baseUrl:'https://switchboard.example',now:()=>Date.parse('2026-11-25T10:00:00Z')});
  await next.requestAccess(f.call('rate-more'),{...args,customerReference:'REF-001'});assert.equal(f.messages.length,3);
});

test('confirmed changes enforce field permissions, optimistic versions, audit and idempotency',async t=>{
  const f=fixture(t),c=await f.verify();
  for(const changes of [{name:'Someone else'},{internal:'override'},{phone:'+447700900124'},{preference:''}]) assert.throws(()=>f.service.save(c,{confirmed:true,version:1,changes}),/editable/);
  assert.throws(()=>f.service.save(c,{confirmed:false,version:1,changes:{preference:'Evening'}}),/agreement/);
  const args={confirmed:true,version:1,changes:{preference:'Evening'}};
  const receipt=f.service.save(c,args); assert.equal(receipt.status,'updated');assert.deepEqual(f.service.save(c,args),receipt);
  assert.throws(()=>f.service.save(c,{...args,changes:{preference:'Afternoon'}}),/combined/);
  assert.equal(f.service.record(f.a.id,'REF-001').value.fields.internal,'Private price floor');
  const c2=await f.verify(f.call('second'));assert.throws(()=>f.service.save(c2,args),/changed/);
  const audit=JSON.parse(f.store.db.prepare('SELECT value FROM customer_changes WHERE call_id=?').get(c.call_id).value);assert.equal(audit.before.preference,'Morning');assert.equal(audit.changes.preference,'Evening');
  f.store.update(f.a.id,{revision:1,customerCreateEnabled:false,customerFields:f.fields.map(x=>({...x,writable:false}))});
  assert.deepEqual(f.service.read(c2).writableFields,['preference'],'draft cannot silently change active permissions');
});

test('new records require verified incoming mobile, reject existing contacts and create once',async t=>{
  const f=fixture(t),c={...f.call('create'),from_number:'+447700900124'};
  await f.service.requestAccess(c,{mode:'new',confirmed:true});f.service.approval(f.token(),true);
  assert.equal(f.service.read(c).needsCreation,true);assert.throws(()=>f.service.bookingContext(c),/Create/);
  const args={confirmed:true,version:0,changes:{preference:'After lunch'}};const receipt=f.service.save(c,args);
  assert.equal(receipt.status,'created');assert.deepEqual(f.service.save(c,args),receipt);assert.equal(f.service.count(f.a.id),2);
  assert.equal(f.service.record(f.a.id,receipt.customerReference).phone,c.from_number);
  assert.equal(f.service.bookingContext(c).customerId,receipt.customerReference);
  const before=f.messages.length;await f.service.requestAccess(f.call('duplicate'),{mode:'new',confirmed:true});assert.equal(f.messages.length,before);
});

test('verification gates real booking context and joins confirmed appointments without duplicating records',async t=>{
  const f=fixture(t);assert.throws(()=>f.service.bookingContext(f.call()),/not verified/);
  const c=await f.verify(), customer=f.service.bookingContext(c);
  assert.deepEqual(customer,{kind:'client',lineId:f.a.id,customerId:'REF-001'});
  new BookingService({db:f.store.db,calendar:{}});
  const record={eventId:'event-1',status:'confirmed',customer,service:'Consultation',start:'2026-11-26T13:00:00Z',end:'2026-11-26T13:30:00Z'};
  const columns=f.store.db.prepare('PRAGMA table_info(calendar_bookings)').all().map(x=>x.name);
  assert.ok(columns.includes('value'));
  f.store.db.prepare('INSERT INTO calendar_bookings VALUES(?,?,?,?,?)').run(c.call_id,'test',0,1,JSON.stringify(record));
  assert.equal(f.service.overview(f.a.id,'REF-001').customer.appointments[0].reference,'event-1');
  assert.equal(f.service.overview(f.b.id,'REF-001').customer,null);
});

test('tool schema exposes only supported fields and browser snapshots disable customer access',t=>{
  const f=fixture(t), tools=buildTools(f.a,'https://switchboard.example/api/webhooks/retell');
  assert.ok(tools.some(x=>x.name==='request_customer_access'));
  const save=tools.find(x=>x.name==='save_customer_record');assert.deepEqual(Object.keys(save.parameters.properties.changes.properties),['preference']);
  assert.match(buildPrompt(f.a),/registered/);
  f.store.setPrepared(f.a.id,{agentId:'web-agent',revision:1,version:0},'testPrepared');
  assert.equal(f.store.profileSnapshot('web-agent').customerRecordsEnabled,false);
  assert.throws(()=>f.service.read(f.call('web','web-agent')),/not enabled/);
});

test('a second client uses a different JSON schema and the same reference without crossing client boundaries',async t=>{
  const f=fixture(t);
  const b=f.store.update(f.b.id,{revision:1,customerReferenceColumn:'Member ID',customerPhoneColumn:'Registered mobile',customerFields:[{key:'membership',source:'Membership',label:'Membership',readable:true,writable:false},{key:'notes',source:'Visit notes',label:'Visit notes',readable:true,writable:true}]});
  const input={format:'json',revision:b.revision,data:JSON.stringify([{'Member ID':'REF-001','Registered mobile':'+447700900123',Membership:'Standard','Visit notes':'Quiet appointment'}])};
  const preview=f.service.import(b.id,input);f.service.import(b.id,{...input,confirmed:true,digest:preview.digest});
  f.prepare(b,'agent-b2');const c=f.call('client-b','agent-b2');
  await f.service.requestAccess(c,{mode:'existing',customerReference:'REF-001',confirmed:true});
  assert.equal(f.service.approval(f.token()).businessName,'Client B');f.service.approval(f.token(),true);
  assert.deepEqual(f.service.read(c).fields,{membership:'Standard',notes:'Quiet appointment'});
  f.service.save(c,{version:1,changes:{notes:'Afternoon appointment'},confirmed:true});
  assert.equal(f.service.record(f.a.id,'REF-001').value.fields.preference,'Morning');
  assert.equal(f.service.record(b.id,'REF-001').value.fields.notes,'Afternoon appointment');
});

test('uncertain SMS sends are not retried and confirmed provider rejection invalidates its approval token',async t=>{
  const f=fixture(t);let count=0;
  f.sender.send=async()=>{count++;throw new Error('uncertain');};
  const args={mode:'existing',customerReference:'REF-001',confirmed:true};
  assert.equal((await f.service.requestAccess(f.call(),args)).status,'pending');
  await f.service.requestAccess(f.call(),args);assert.equal(count,1);assert.equal(f.service.read(f.call()).status,'pending');
  f.sender.send=async(to,body)=>{f.messages.push({to,body});return {status:'failed'};};
  await f.service.requestAccess(f.call('failure'),args);assert.throws(()=>f.service.approval(f.token(),true),/invalid/);
});

test('a later verified call reads only its own bounded last-checked appointments and preserves source fields',async t=>{
  const f=fixture(t),earlier=await f.verify();
  const before=f.service.record(f.a.id,'REF-001').value.fields;
  const insert=f.store.db.prepare('INSERT INTO calendar_bookings VALUES(?,?,?,?,?)');
  function booking(id,customer,start,status='confirmed') {
    const value={eventId:id,status,service:'Demo consultation',timezone:'Europe/London',customer,start,end:start+1800000,callbackNumber:'+447700900999',callerName:'Private appointment name',intakeAnswers:{internal:'Do not disclose'},needsReview:status==='pending'};
    insert.run(id,'calendar',start,start+1800000,JSON.stringify(value));
  }
  for(let i=0;i<22;i++) booking('own-'+i,{kind:'client',lineId:f.a.id,customerId:'REF-001'},Date.parse('2026-11-26T13:00:00Z')+i*86400000,i===21?'pending':'confirmed');
  booking('other-line',{kind:'client',lineId:f.b.id,customerId:'REF-001'},Date.parse('2027-01-01T13:00:00Z'));
  booking('other-customer',{kind:'client',lineId:f.a.id,customerId:'REF-OTHER'},Date.parse('2027-01-02T13:00:00Z'));
  f.service.endCall(earlier.call_id);
  const next=f.call('later-call');assert.equal(f.service.read(next).status,'pending');assert.equal(f.service.read(next).appointments,undefined);
  await f.verify(next);
  const result=f.service.read(next);assert.equal(result.appointments.length,20);assert.equal(result.appointments[0].reference,'own-21');assert.equal(result.appointments.at(-1).reference,'own-2');
  assert.equal(result.appointments[0].status,'pending');assert.equal(result.appointments[0].needsReview,true);assert.equal(result.appointments[1].status,'confirmed');
  assert.match(result.appointmentStatusNotice,/last checked.*not current/);assert.match(result.appointmentStatusNotice,/Pending.*not confirmed/);
  assert.equal(result.appointments[0].start,'2026-12-17T13:00:00.000Z');
  assert.ok(!JSON.stringify(result.appointments).includes('Private appointment'));assert.ok(!JSON.stringify(result.appointments).includes('+447700900999'));assert.ok(!JSON.stringify(result.appointments).includes('Do not disclose'));
  assert.deepEqual(f.service.record(f.a.id,'REF-001').value.fields,before);
  assert.deepEqual(f.service.overview(f.a.id,'REF-001').customer.appointments,result.appointments);
});

test('connected-source prompt distinguishes fresh reads from imports and never promises CRM writes',t=>{
 const {store,a}=fixture(t);
 const sourcePrompt=buildPrompt({...store.line(a.id),customerConnectionId:'source-connection'});
 assert.match(sourcePrompt,/source\.checkedAt/);assert.match(sourcePrompt,/source connection is read-only/);assert.match(sourcePrompt,/never present cached data as current/);
 assert.doesNotMatch(sourcePrompt,/Customer data is an imported snapshot/);
 const imported=buildPrompt(store.line(a.id));assert.match(imported,/Customer data is an imported snapshot/);assert.match(imported,/appointmentStatusNotice/);
});

test('CRM write tools require a pinned policy and a server-issued write version',t=>{
 const {store,a}=fixture(t),profile={...store.line(a.id),customerConnectionId:'crm-source'};
 assert.equal(buildTools(profile,'https://example.test/api/webhooks/retell').some(tool=>tool.name==='save_customer_record'),false);
 profile.customerConnectionWriteRevision=1;
 const tool=buildTools(profile,'https://example.test/api/webhooks/retell').find(tool=>tool.name==='save_customer_record');
 assert.equal(tool.parameters.properties.writeVersion.type,'string');assert.ok(tool.parameters.required.includes('writeVersion'));assert.equal(tool.timeout_ms,60000);
 const prompt=buildPrompt(profile);assert.match(prompt,/latest writeVersion/);assert.match(prompt,/status=needs_review/);assert.match(prompt,/calendar booking are separate/);assert.doesNotMatch(prompt,/source connection is read-only/);
});


test('customer keys are stable across updates and restarts, isolated per line and not credentials',async t=>{
  const f=fixture(t),first=f.service.record(f.a.id,'REF-001').customer_key;
  assert.match(first,/^[a-f0-9-]{36}$/);
  const imported={...f.input,revision:f.b.revision};const preview=f.service.import(f.b.id,imported);
  f.service.import(f.b.id,{...imported,confirmed:true,digest:preview.digest});
  assert.notEqual(f.service.record(f.b.id,'REF-001').customer_key,first);
  assert.equal(f.service.read(f.call()).customerKey,undefined);
  const call=await f.verify();assert.equal(f.service.read(call).customerKey,first);
  const result=f.service.save(call,{confirmed:true,version:1,changes:{preference:'Evening'}});
  assert.equal(result.customerKey,first);
  const reopened=new CustomerRecords({store:f.store,sender:f.sender});
  assert.equal(reopened.record(f.a.id,'REF-001').customer_key,first);
  assert.equal(reopened.record(f.a.id,first),null,'a key is not a lookup or access token');
});
