import test from 'node:test';
import assert from 'node:assert/strict';
import product from '../src/products/surveying.mjs';
import {defaultProfile,validateProfile} from '../src/validation.mjs';
import {buildPrompt,buildTools,buildAgentPayload} from '../src/conversation.mjs';
import {Store} from '../src/store.mjs';
import {BookingService} from '../src/calendar.mjs';

const profile=()=>validateProfile({...defaultProfile('Survey demo','Fictional Survey Practice'),...product.profile});

test('survey pack configures bounded intake, consultation-only booking and clarification',()=>{
  const value=profile();
  assert.equal(value.bookingEnabled,false);
  assert.equal(value.approvedBookingEnabled,false);
  assert.equal(value.emailMode,'disabled');
  assert.equal(value.bookingDuration,15);
  assert.match(value.bookingService,/telephone consultation/);
  assert.deepEqual(value.intakeFields.filter(f=>f.required).map(f=>f.key),['property_address','survey_type']);
  assert.deepEqual(Object.keys(product.sample.answers),value.intakeFields.map(f=>f.key));
  assert.ok(value.intakeFields.length<=6);
  const enabled={...value,bookingEnabled:true,bookingCalendarId:'fictional-calendar'};
  const prompt=buildPrompt(enabled);
  assert.match(prompt,/Ask for clarification/);
  assert.match(prompt,/never describe this as a confirmed property inspection/);
  const tools=buildTools(enabled,'https://example.test/api/webhooks/retell');
  const book=tools.find(t=>t.name==='book_appointment');
  assert.deepEqual(book.parameters.properties.intakeAnswers.required,['property_address','survey_type']);
  assert.equal(book.parameters.properties.intakeAnswers.additionalProperties,false);
  assert.equal(tools.some(t=>t.name==='book_approved_job'),false);
  const extracted=buildAgentPayload(enabled,'fictional-llm',null,'fictional-voice').post_call_analysis_data;
  for(const field of value.intakeFields)assert.ok(extracted.some(item=>item.name==='intake_'+field.key));
});

test('survey consultation requires agreed details and persists corrected answers once',async()=>{
  const store=new Store(':memory:',{seed:false});
  try {
    const line=store.create({...profile(),bookingEnabled:true,bookingCalendarId:'fictional-calendar',bookingLeadHours:0});
    const events=new Map();let inserts=0;
    const calendar={busy:async()=>[],getEvent:async(_,id)=>events.get(id)||null,insertEvent:async(_,event)=>{inserts++;events.set(event.id,{...event,status:'confirmed'});return events.get(event.id);}};
    const service=new BookingService({db:store.db,calendar,now:()=>Date.parse('2026-12-03T08:00:00Z')});
    const ctx={callId:'survey-demo-call',agentId:'survey-demo-agent',profile:line};
    const slot=(await service.availability(ctx,{date:'2026-12-04'})).slots[0];
    const args={slotToken:slot.token,callerName:product.sample.callerName,callbackNumber:product.sample.callbackNumber,confirmed:true};
    await assert.rejects(service.book(ctx,{...args,intakeAnswers:{survey_type:'Needs guidance'}}),/Confirm Property address/);
    await assert.rejects(service.book(ctx,{...args,confirmed:false,intakeAnswers:product.sample.answers}),/Confirm the caller/);
    await assert.rejects(service.book(ctx,{...args,intakeAnswers:{...product.sample.answers,fee:'100'}}),/requested details/);
    assert.equal(inserts,0);
    const intakeAnswers={...product.sample.answers,property_address:'41 Fictional Lane, Demo Town, ZZ1 1ZZ'};
    const booked=await service.book(ctx,{...args,intakeAnswers});
    assert.equal(booked.status,'confirmed');
    assert.equal((await service.book(ctx,{...args,intakeAnswers})).eventId,booked.eventId);
    assert.equal(inserts,1);
    assert.match(events.get(booked.eventId).description,/Property address: 41 Fictional Lane/);
    assert.match(events.get(booked.eventId).summary,/telephone consultation/);
    assert.doesNotMatch(events.get(booked.eventId).description,/Property address: 14 Fictional Lane/);
  }finally{store.close();}
});
