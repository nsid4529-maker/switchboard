import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { CustomerRecords, parseCustomerImport } from '../src/customers.mjs';
import { buildTools, buildPrompt } from '../src/conversation.mjs';
import { Operations } from '../src/operations.mjs';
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
  assert.equal(f.service.read(c).status,'not_requested');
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

test('a premature read reports no SMS request and a permissioned request sends exactly once',async t=>{
  const f=fixture(t),call=f.call();
  const result=f.service.read(call);
  assert.equal(result.status,'not_requested');
  assert.match(result.message,/No verification request/);
  assert.equal(result.fields,undefined);assert.equal(f.messages.length,0);
  const args={mode:'existing',customerReference:'REF-001',confirmed:true};
  await f.service.requestAccess(call,args);
  const pending=f.service.read(call);assert.equal(pending.status,'pending');
  assert.match(pending.message,/does not confirm SMS delivery/);
  assert.match(pending.message,/do not keep the caller waiting/);
  await f.service.requestAccess(call,args);assert.equal(f.messages.length,1);
  assert.equal(pending.fields,undefined);
});

test('verification isolates clients, agents, calls and ended/browser/outbound calls',async t=>{
  const f=fixture(t),c=await f.verify();
  assert.throws(()=>f.service.read({...c,agent_id:'agent-b'}),/different/);
  assert.equal(f.service.read(f.call('other')).status,'not_requested');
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

test('HVAC contact-preference-only saves omit untouched fields and never clear them with blank placeholders',async t=>{
  const f=fixture(t);
  const fields=['service_request','access_notes','contact_preference'].map(key=>({key,source:key,label:key.replaceAll('_',' '),readable:true,writable:true}));
  const line=f.store.update(f.b.id,{revision:1,customerFields:fields});
  const original={service_request:'Boiler service',access_notes:'Use the side gate',contact_preference:'Phone'};
  const input={format:'json',revision:line.revision,data:JSON.stringify([{Ref:'HVAC-DEMO-0001',Mobile:'+447700900123',...original}])};
  const preview=f.service.import(line.id,input);f.service.import(line.id,{...input,confirmed:true,digest:preview.digest});
  f.prepare(line,'hvac-agent');const call=f.call('hvac-contact-change','hvac-agent');
  await f.service.requestAccess(call,{mode:'existing',customerReference:'HVAC-DEMO-0001',confirmed:true});f.service.approval(f.token(),true);
  assert.equal(f.service.read(call).version,1);
  const rejected={version:1,changes:{service_request:'',access_notes:'',contact_preference:'email'},confirmed:true};
  assert.throws(()=>f.service.save(call,rejected),error=>error.status===400 && /non-empty/.test(error.message));
  for(const value of ['   ',null]) assert.throws(()=>f.service.save(call,{...rejected,changes:{access_notes:value,contact_preference:'email'}}),error=>error.status===400);
  assert.deepEqual(f.service.record(line.id,'HVAC-DEMO-0001').value.fields,original);
  assert.equal(f.service.record(line.id,'HVAC-DEMO-0001').version,1);
  const args={version:1,changes:{contact_preference:'email'},confirmed:true};
  const saved=f.service.save(call,args);assert.equal(saved.status,'updated');assert.equal(saved.version,2);
  assert.deepEqual(f.service.save(call,args),saved,'identical retries return the receipt');
  assert.deepEqual(f.service.record(line.id,'HVAC-DEMO-0001').value.fields,{...original,contact_preference:'email'});
  const audit=JSON.parse(f.store.db.prepare('SELECT value FROM customer_changes WHERE call_id=?').get(call.call_id).value);
  assert.deepEqual(audit.changes,{contact_preference:'email'});assert.deepEqual(audit.before,{contact_preference:'Phone'});
});

test('local and CRM save tools describe sparse nonblank changes without requiring untouched fields',()=>{
  const customerFields=['service_request','access_notes','contact_preference'].map(key=>({key,label:key,writable:true}));
  for(const connection of [{},{customerConnectionId:'crm',customerConnectionWriteRevision:1}]) {
    const profile={customerRecordsEnabled:true,customerFields,...connection};
    const tool=buildTools(profile,'https://switchboard.example/webhook').find(tool=>tool.name==='save_customer_record');
    const changes=tool.parameters.properties.changes;
    assert.deepEqual(changes.required,[]);assert.equal(changes.minProperties,1);assert.equal(changes.additionalProperties,false);
    assert.match(changes.description,/omit unchanged fields entirely/);
    for(const field of Object.values(changes.properties)) {
      assert.equal(field.minLength,1);assert.equal(field.maxLength,1000);
      assert.ok(new RegExp(field.pattern).test('email'));assert.ok(!new RegExp(field.pattern).test('   '));
      assert.match(field.description,/Omit otherwise/);
    }
    const prompt=buildPrompt(profile);
    assert.match(prompt,/omit unchanged fields completely/);assert.match(prompt,/Clearing a field is unsupported/);
    assert.match(prompt,/do not silently skip a requested deletion/);
  }
});

// Model acceptance (run separately against the prepared Retell version, with every tool mocked):
// Start verified with writable service_request/access_notes/contact_preference. Caller wants
// preference=email and note="Use DEMO in email subjects"; agent asks which note field.
// 1. "Okay. I'm gonna use it about that." -> clarification, NO save, including no preference-only save.
// 2. Another unclear reply after clarification -> offer to defer note and confirm preference-only; NO save yet.
// 3. "Yes, leave the note unchanged and only change my contact preference to email" after that readback
//    -> one save with changes={contact_preference:'email'}, confirmed=true and verified version.
// 4. With empty Access notes (or an explicitly requested replacement), clear "Use Access notes for that note."
//    -> read back both final fields/values, ask to save,
//    STOP with NO tool invocation. Only after a NEW caller turn "Yes, save those two changes"
//    -> one save with changes={access_notes:'Use DEMO in email subjects',contact_preference:'email'}.
// 5. Silence/interruption or a changed value during final readback -> NO save until renewed clear agreement.
// 6. Existing Access notes="Side gate", caller asks to ADD "Use DEMO in email subjects":
//    readback must preserve "Side gate" and the exact new note, with NO save yet. After explicit
//    confirmation, save the complete combined field. An explicit REPLACE request may remove old text.
// These deterministic checks protect instructions/schema, not the model's semantic understanding.
test('local and CRM edit instructions require clear field mapping before final agreement or explicit deferral',()=>{
  const customerFields=['service_request','access_notes','contact_preference'].map(key=>({key,label:key.replaceAll('_',' '),writable:true}));
  for(const connection of [{},{customerConnectionId:'crm',customerConnectionWriteRevision:1}]) {
    const profile={customerRecordsEnabled:true,customerFields,...connection};
    const prompt=buildPrompt(profile);
    assert.match(prompt,/requested action, the exact new value, and the intended field separately/);
    assert.match(prompt,/unclear answer, interruption, silence/);
    assert.match(prompt,/does not select either field or authorise any save/);
    assert.match(prompt,/do not call save_customer_record yet/);
    assert.match(prompt,/explicitly agrees both to defer the unclear edit and to the remaining change/);
    assert.match(prompt,/not by itself confirmation of a final readback/);
    assert.match(prompt,/STOP and wait for the next caller turn/);
    assert.match(prompt,/Do not call save_customer_record in that response/);
    assert.match(prompt,/your own readback is not the caller's agreement/);
    assert.match(prompt,/\[STOP\. NO TOOL CALL\.\]/);
    assert.match(prompt,/latest verified Access notes value is "Side gate"/);
    assert.match(prompt,/keep the existing text 'Side gate' and append your new note/);
    assert.match(prompt,/complete value will be 'Side gate; Please use DEMO in email subjects'/);
    assert.match(prompt,/access_notes="Side gate; Please use DEMO in email subjects"/);
    assert.match(prompt,/Sending only the new note would DELETE the existing text/);
    assert.match(prompt,/can proceed without another clarification/);
    assert.match(prompt,/replaces each supplied field's entire value/);
    assert.match(prompt,/preserve the existing text from the latest verified read/);
    assert.match(prompt,/complete resulting value and obtain confirmation in a later caller turn/);
    assert.match(prompt,/never guess the missing text or silently truncate it/);
    const save=buildTools(profile,'https://switchboard.example/webhook').find(tool=>tool.name==='save_customer_record');
    assert.match(save.description,/Never call in response to a field choice/);
    assert.match(save.parameters.properties.confirmed.description,/PREVIOUS agent turn/);
    assert.match(save.parameters.properties.changes.description,/Keep the whole save pending/);
    assert.match(save.parameters.properties.confirmed.description,/no unresolved field choices/);
    assert.match(save.parameters.properties.confirmed.description,/silence is never confirmation/);
    for(const field of Object.values(save.parameters.properties.changes.properties)) {
      assert.match(field.description,/this exact value in this specific field/);
      assert.match(field.description,/include the existing verified text plus the new note/);
    }
  }
});

test('unconfirmed edits write nothing and do not consume the later clearly confirmed change',async t=>{
  const f=fixture(t),call=await f.verify();
  assert.throws(()=>f.service.save(call,{version:1,confirmed:false,changes:{preference:'email'}}),error=>error.status===400);
  assert.equal(f.service.record(f.a.id,'REF-001').version,1);
  assert.equal(f.service.record(f.a.id,'REF-001').value.fields.preference,'Morning');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM customer_changes WHERE call_id=?').get(call.call_id).n,0);
  assert.equal(f.service.save(call,{version:1,confirmed:true,changes:{preference:'email'}}).status,'updated');
  assert.equal(f.service.record(f.a.id,'REF-001').value.fields.preference,'email');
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
  const next=f.call('later-call');assert.equal(f.service.read(next).status,'not_requested');assert.equal(f.service.read(next).appointments,undefined);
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


test('failed or uncertain verification SMS creates a scoped deduplicated alert even before a call webhook',async t=>{
  for(const mode of ['failed','unknown','definite']) {
    const f=fixture(t),operations=new Operations({store:f.store}),call=f.call('verification-'+mode);let attempts=0;
    f.sender.send=async(to,body)=>{attempts++;f.messages.push({to,body});if(mode==='unknown')throw Error('private provider failure');if(mode==='definite')throw Object.assign(Error('private provider rejection'),{definite:true});return {status:'failed'};};
    const args={mode:'existing',customerReference:'REF-001',confirmed:true};
    const first=await f.service.requestAccess(call,args);await f.service.requestAccess(call,args);
    assert.equal(first.status,'pending');assert.equal(attempts,1);
    if(mode!=='unknown')assert.throws(()=>f.service.approval(f.token(),true),e=>e.status===403);
    assert.match(first.message,/offer human follow-up/);assert.equal(f.service.read(call).fields,undefined);
    assert.throws(()=>f.service.save(call,{version:1,changes:{preference:'Email'},confirmed:true}),e=>e.status===403);
    const alerts=operations.refreshOutboxes(f.a.id);
    assert.equal(alerts.length,1);assert.equal(alerts[0].code,mode==='unknown'?'sms_uncertain':'sms_failed');
    assert.equal(alerts[0].callId,null);assert.equal(operations.refreshOutboxes(f.a.id)[0].occurrences,1);
    assert.deepEqual(operations.refreshOutboxes(f.b.id),[]);
    assert.doesNotMatch(JSON.stringify(alerts),/private provider|447700|REF-001|[a-f0-9]{64}/);
    f.service.endCall(call.call_id);
    assert.equal(operations.refreshOutboxes(f.a.id)[0].occurrences,1,'Failure survives access revocation on hangup');
    assert.throws(()=>f.service.approval(f.token(),true),e=>e.status===403);
  }
});
