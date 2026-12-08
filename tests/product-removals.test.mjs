import test from 'node:test';
import assert from 'node:assert/strict';
import product from '../src/products/removals.mjs';
import {defaultProfile,validateProfile} from '../src/validation.mjs';
import {buildPrompt,buildTools,buildAgentPayload} from '../src/conversation.mjs';
import {Store} from '../src/store.mjs';
import {BookingService} from '../src/calendar.mjs';

const settings=()=>({...defaultProfile('Fictional moving desk','Demo Moves'),...product.profile});

test('moving enquiry template validates without activating bookings or messaging',()=>{
  const profile=validateProfile(settings());
  assert.equal(profile.intakeFields.length,6);
  assert.equal(profile.bookingEnabled,false);
  assert.equal(profile.approvedBookingEnabled,false);
  assert.equal(profile.smsEnabled,false);
  assert.equal(profile.emailMode,'disabled');
  assert.deepEqual(Object.keys(product.sample.answers),profile.intakeFields.map(field=>field.key));
  assert.equal(new Set(profile.intakeFields.map(field=>field.key)).size,6);
});

test('moving enquiry fields reach voice, extraction and consultation tools without a removal-job tool',()=>{
  const profile={...settings(),bookingEnabled:true,bookingCalendarId:'fictional-calendar'};
  const prompt=buildPrompt(profile),tools=buildTools(profile,'https://switchboard.example/api/webhooks/retell');
  const book=tools.find(tool=>tool.name==='book_appointment');
  assert.deepEqual(Object.keys(book.parameters.properties.intakeAnswers.properties),product.profile.intakeFields.map(field=>field.key));
  assert.deepEqual(book.parameters.properties.intakeAnswers.required,['collection_postcode']);
  assert.equal(book.parameters.properties.intakeAnswers.additionalProperties,false);
  assert.ok(!tools.some(tool=>tool.name==='book_approved_job'));
  assert.match(prompt,/Clarify ambiguous dates and postcodes/);
  assert.match(prompt,/Never commit a removal job, crew, van/);
  const extracted=buildAgentPayload(profile,'fictional-llm',null,'fictional-voice').post_call_analysis_data;
  for(const field of profile.intakeFields)assert.ok(extracted.some(item=>item.name==='intake_'+field.key));
});

test('consultation rejects missing collection details and books optional-unknown intake without inventing a moving date',async()=>{
  const store=new Store(':memory:',{seed:false});
  try {
    const profile=store.create({...settings(),bookingEnabled:true,bookingCalendarId:'fictional-calendar',bookingLeadHours:0,bookingWeekdays:'1,2,3,4,5,6,7'});
    const events=new Map();
    const calendar={busy:async()=>[],getEvent:async(_,id)=>events.get(id)||null,insertEvent:async(_,event)=>{events.set(event.id,{...event,status:'confirmed'});return events.get(event.id);}};
    const booking=new BookingService({db:store.db,calendar,now:()=>Date.parse('2027-01-04T07:00:00Z')});
    const context={callId:'fictional-moving-enquiry',agentId:'fictional-agent',profile};
    const slot=(await booking.availability(context,{date:'2027-01-05'})).slots[0];
    const args={slotToken:slot.token,callerName:product.sample.callerName,callbackNumber:product.sample.callbackNumber,confirmed:true};
    await assert.rejects(booking.book(context,args),/Collection postcode/);
    await assert.rejects(booking.book(context,{...args,intakeAnswers:{collection_postcode:'E17 7AA',price:'100'}}),/requested details/);
    assert.equal(events.size,0);
    const saved=await booking.book(context,{...args,intakeAnswers:{collection_postcode:'E17 7AA'}});
    assert.equal(saved.status,'confirmed');
    assert.equal(saved.service,'Telephone moving-quote consultation');
    assert.match([...events.values()][0].description,/Requested moving date: Not supplied/);
    assert.match([...events.values()][0].description,/Destination postcode: Not supplied/);
    const repeated=await booking.book(context,{...args,intakeAnswers:{collection_postcode:'E17 7AA'}});
    assert.equal(repeated.eventId,saved.eventId);
    assert.equal(events.size,1);
  } finally {store.close();}
});
