import test from 'node:test';
import assert from 'node:assert/strict';
import product from '../src/products/accounting.mjs';
import {defaultProfile,validateProfile} from '../src/validation.mjs';
import {buildPrompt,buildTools,buildAgentPayload} from '../src/conversation.mjs';
import {Store} from '../src/store.mjs';
import {BookingService} from '../src/calendar.mjs';

const profile=()=>validateProfile({...defaultProfile('Accounting demo','Example Ledger Demo'),...product.profile});

test('accounting template remains draft-safe and exposes minimal intake to the existing voice pipeline',()=>{
  const draft=profile();
  assert.equal(draft.bookingEnabled,false);
  assert.equal(draft.emailMode,'disabled');
  assert.equal(draft.customerUpdatesEnabled,false);
  assert.equal(draft.intakeFields.length,4);
  const configured={...draft,bookingEnabled:true,bookingCalendarId:'fictional-calendar'};
  const tool=buildTools(configured,'https://example.test/api/webhooks/retell').find(t=>t.name==='book_appointment');
  assert.deepEqual(tool.parameters.properties.intakeAnswers.required,['business_type','help_needed']);
  assert.equal(tool.parameters.properties.intakeAnswers.additionalProperties,false);
  assert.deepEqual(Object.keys(tool.parameters.properties.intakeAnswers.properties),draft.intakeFields.map(f=>f.key));
  const extraction=buildAgentPayload(configured,'fictional-llm',null,'fictional-voice').post_call_analysis_data;
  for(const field of draft.intakeFields)assert.ok(extraction.some(item=>item.name==='intake_'+field.key));
  const prompt=buildPrompt(configured);
  assert.match(prompt,/ask a short clarification instead of guessing/);
  assert.match(prompt,/Do not collect bank details/);
  assert.match(prompt,/not an accepted engagement/);
  assert.match(prompt,/Answer supported general questions directly without forcing intake/);
  assert.equal(product.sample.answers.deadline,'');
  assert.ok(product.followUp.body.includes('has not been sent'));
});

test('accounting consultation rejects missing essential details and permits an unknown deadline',async()=>{
  const store=new Store(':memory:',{seed:false});
  try {
    const line=store.create({...profile(),bookingEnabled:true,bookingCalendarId:'fictional-calendar',bookingLeadHours:0,bookingWeekdays:'1,2,3,4,5,6,7'});
    const events=new Map();
    const calendar={busy:async()=>[],getEvent:async(_,id)=>events.get(id)||null,insertEvent:async(_,event)=>{const saved={...event,status:'confirmed'};events.set(event.id,saved);return saved;}};
    const booking=new BookingService({db:store.db,calendar,now:()=>Date.parse('2026-12-03T08:00:00Z')});
    const context={callId:'accounting-demo-call',agentId:'accounting-demo-agent',profile:line};
    const slot=(await booking.availability(context,{date:'2026-12-04'})).slots[0];
    const args={slotToken:slot.token,callerName:product.sample.callerName,callbackNumber:product.sample.callbackNumber,confirmed:true};
    await assert.rejects(booking.book(context,{...args,intakeAnswers:{business_type:'Sole trader'}}),/Help needed/);
    assert.equal(events.size,0);
    const result=await booking.book(context,{...args,intakeAnswers:product.sample.answers});
    assert.equal(result.status,'confirmed');
    assert.equal(events.size,1);
    assert.match(events.get(result.eventId).summary,/Introductory accounting telephone consultation/);
    assert.match(events.get(result.eventId).description,/Business type: Sole trader/);
    assert.equal((await booking.book(context,{...args,intakeAnswers:product.sample.answers})).eventId,result.eventId);
    assert.equal(events.size,1);
  } finally {store.close();}
});
