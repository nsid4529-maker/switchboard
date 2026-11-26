import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ApprovedJobs } from '../src/approved-jobs.mjs';
import { BookingService } from '../src/calendar.mjs';

const profile = { id:'client-line', timezone:'Europe/London', approvedBookingEnabled:true, bookingEnabled:true, bookingCalendarId:'resource-a', bookingService:'Consultation', bookingDuration:30, bookingStart:'09:00', bookingEnd:'17:00', bookingWeekdays:'1,2,3,4,5', bookingLeadHours:1, bookingHorizonDays:30 };
const spec = { title:'On-site assessment', customerName:'Example Customer', callbackNumber:'+442079460000', details:'Agreed work scope and access requirements.', quotePence:25000, currency:'GBP', durationMinutes:120, bufferMinutes:30, calendarIds:['resource-a','resource-b'], allowedDate:'2026-11-23', earliestStart:'09:00', latestFinish:'17:00', approved:true };
const lookup = order => ({ bookingReference:order.bookingReference, callbackNumber:order.callbackNumber, date:order.allowedDate });
const bookingArgs = slot => ({slotToken:slot.token,confirmed:true});
const surveyArgs = slot => ({slotToken:slot.token,callerName:'Survey customer',callbackNumber:'+442079460001',confirmed:true});
const status = code => error => error.status === code;

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let clock = Date.parse('2026-11-23T07:00:00Z');
  const events = new Map(), writes = [], busy = [];
  const calendar = {
    busy:async(id,start,end)=>{busy.push({id,start,end});return [];},
    getEvent:async(id,eventId)=>events.get(`${id}/${eventId}`)||null,
    insertEvent:async(id,event)=>{writes.push({id,event});const saved={...event,status:'confirmed'};events.set(`${id}/${event.id}`,saved);return saved;},
  };
  const booking = new BookingService({db,calendar,now:()=>clock});
  const service = new ApprovedJobs({db,calendar,booking,now:()=>clock});
  const context = {callId:'returning-caller',agentId:'approved-agent',profile:{...profile}};
  const order = service.approve(profile,'source-enquiry',spec);
  return {db,calendar,booking,service,context,order,events,writes,busy,now:()=>clock,advance:ms=>{clock+=ms;}};
}

test('approved jobs validate company-approved scope, price, duration, date and resource calendars', t => {
  const {service}=fixture(t);
  for(const patch of [{approved:false},{customerName:''},{title:'x'.repeat(121)},{details:'x'.repeat(4001)},{callbackNumber:'0201234'},{quotePence:-1},{quotePence:1.5},{quotePence:'25000'},{currency:'USD'},{durationMinutes:0},{durationMinutes:20},{bufferMinutes:121},{calendarIds:[]},{calendarIds:['same','same']},{calendarIds:['a','b','c','d','e']},{allowedDate:'2026-02-30'},{allowedDate:'2026-11-22'},{earliestStart:'99:00'},{earliestStart:'16:00',latestFinish:'17:00'}]) {
    assert.throws(()=>service.approve(profile,'another-enquiry',{...spec,...patch}),status(400));
  }
  assert.equal(service.list(profile.id).length,1);
  assert.throws(()=>service.approve(profile,'source-enquiry',spec),status(409));
  const oneResource=service.approve(profile,'one-resource',{...spec,calendarIds:['staff-calendar']});
  assert.equal(oneResource.status,'approved');
  assert.match(oneResource.bookingReference,/^[A-F0-9]{16}$/);
});

test('approved job lookup requires reference, matching callback and line, and preserves the approved date', async t => {
  const {service,context,order,busy}=fixture(t);
  for(const [ctx,args] of [[context,{...lookup(order),bookingReference:'0000000000000000'}],[context,{...lookup(order),callbackNumber:'+442079460999'}],[{...context,profile:{...profile,id:'other-client'}},lookup(order)]]) {
    await assert.rejects(service.availability(ctx,args),error=>error.status===400&&!error.message.includes(spec.customerName)&&!error.message.includes(spec.details));
  }
  await assert.rejects(service.availability({...context,profile:{...profile,approvedBookingEnabled:false}},lookup(order)),status(403));
  await assert.rejects(service.availability(context,{...lookup(order),date:'2026-11-24'}),status(400));
  await assert.rejects(service.availability(context,{...lookup(order),afterTime:'99:00'}),status(400));
  assert.equal(busy.length,0);
  const result=await service.availability(context,{...lookup(order),bookingReference:order.bookingReference.toLowerCase().match(/.{1,4}/g).join(' '),afterTime:'13:00'});
  assert.equal(result.slots[0].start,'2026-11-23T13:00:00.000Z');
  assert.equal(result.job.quotePence,25000);
  assert.deepEqual(new Set(busy.map(call=>call.id)),new Set(spec.calendarIds));
});

test('approved job offers bind consent, call, agent, line policy and expiration', async t => {
  const {service,context,order,writes,advance}=fixture(t);
  const slot=(await service.availability(context,lookup(order))).slots[0];
  await assert.rejects(service.book(context,{...bookingArgs(slot),confirmed:false}),status(400));
  await assert.rejects(service.book({...context,callId:'different-caller'},bookingArgs(slot)),status(400));
  await assert.rejects(service.book({...context,agentId:'different-agent'},bookingArgs(slot)),status(400));
  await assert.rejects(service.book({...context,profile:{...profile,bookingLeadHours:2}},bookingArgs(slot)),status(400));
  await assert.rejects(service.book(context,{slotToken:'invented',confirmed:true}),status(400));
  advance(16*60000);
  await assert.rejects(service.book(context,bookingArgs(slot)),status(400));
  assert.equal(writes.length,0);
});

test('every resource must be free, including the buffer, and availability is rechecked before writing', async t => {
  const {service,context,order,calendar,writes}=fixture(t);
  let occupied=false;
  calendar.busy=async id=>id==='resource-b' ? [{start:Date.parse('2026-11-23T09:00:00Z'),end:Date.parse(occupied?'2026-11-23T17:00:00Z':'2026-11-23T11:00:00Z')}] : [];
  const slot=(await service.availability(context,lookup(order))).slots[0];
  assert.equal(slot.start,'2026-11-23T11:00:00.000Z');
  occupied=true;
  await assert.rejects(service.book(context,bookingArgs(slot)),status(409));
  assert.equal(writes.length,0);
  assert.equal(service.getForCall(context.callId).length,0);
});

test('approved confirmation reserves both resources and retries or another call cannot duplicate the job', async t => {
  const {service,context,order,writes}=fixture(t);
  const first=(await service.availability(context,lookup(order))).slots[0];
  const second=(await service.availability(context,lookup(order))).slots[1];
  const result=await service.book(context,bookingArgs(first));
  assert.equal(result.status,'confirmed');
  assert.equal(result.end,'2026-11-23T11:00:00.000Z');
  assert.equal(result.quotePence,25000);
  assert.equal(writes.length,2);
  assert.ok(writes.every(write=>write.event.end.dateTime==='2026-11-23T11:30:00.000Z'&&!write.event.attendees));
  assert.equal((await service.book(context,bookingArgs(first))).status,'confirmed');
  assert.equal(writes.length,2);
  await assert.rejects(service.book(context,bookingArgs(second)),status(409));
  const another={...context,callId:'another-returning-call'};
  const existing=await service.availability(another,lookup(order));
  assert.equal(existing.status,'already_booked');
  assert.deepEqual(existing.slots,[]);
  await assert.rejects(service.book(another,bookingArgs(first)),status(400));
  const summary=service.getForCall(context.callId)[0];
  assert.equal(summary.reservedUntil,'2026-11-23T11:30:00.000Z');
  assert.equal(summary.status,'confirmed');
  assert.equal(summary.customerName,undefined);
  assert.equal(summary.details,undefined);
  assert.equal(service.getForCall('source-enquiry')[0].id,order.id);
});

test('simultaneous approved jobs and survey bookings share resource locks and durable reservations', async t => {
  const {service,booking,context,order,calendar}=fixture(t);
  const orderTwo=service.approve(profile,'second-source',{...spec,customerName:'Second customer'});
  const contextTwo={...context,callId:'second-caller'};
  const slot=(await service.availability(context,lookup(order))).slots[0];
  const slotTwo=(await service.availability(contextTwo,lookup(orderTwo))).slots[0];
  const surveyContext={...context,callId:'survey-caller'};
  const surveySlot=(await booking.availability(surveyContext,{date:spec.allowedDate})).slots[0];
  let release,started;
  const gate=new Promise(resolve=>{release=resolve;});
  const ready=new Promise(resolve=>{started=resolve;});
  calendar.busy=async()=>{started();await gate;return [];};
  const pending=service.book(context,bookingArgs(slot));
  await ready;
  await assert.rejects(service.book(contextTwo,bookingArgs(slotTwo)),status(409));
  await assert.rejects(booking.book(surveyContext,surveyArgs(surveySlot)),status(409));
  release();
  assert.equal((await pending).status,'confirmed');
  calendar.busy=async()=>[];
  await assert.rejects(service.book(contextTwo,bookingArgs(slotTwo)),status(409));
  await assert.rejects(booking.book(surveyContext,surveyArgs(surveySlot)),status(409));
  assert.equal((await booking.availability(surveyContext,{date:spec.allowedDate})).slots[0].start,'2026-11-23T11:30:00.000Z');
});

test('survey reservations also prevent an approved job from taking that resource', async t => {
  const {service,booking,context,order}=fixture(t);
  const slot=(await service.availability(context,lookup(order))).slots[0];
  const surveyContext={...context,callId:'survey-first'};
  const surveySlot=(await booking.availability(surveyContext,{date:spec.allowedDate})).slots[0];
  assert.equal((await booking.book(surveyContext,surveyArgs(surveySlot))).status,'confirmed');
  await assert.rejects(service.book(context,bookingArgs(slot)),status(409));
  assert.equal((await service.availability(context,lookup(order))).slots[0].start,'2026-11-23T09:30:00.000Z');
});

test('partial resource writes remain pending across restarts and recover only the missing event', async t => {
  const {service,booking,context,order,calendar,db,now,writes,events}=fixture(t);
  const insert=calendar.insertEvent;
  let failed=false;
  calendar.insertEvent=async(id,event)=>{if(id==='resource-b'&&!failed){failed=true;throw new Error('Simulated connection failure');}return insert(id,event);};
  const slot=(await service.availability(context,lookup(order))).slots[0];
  assert.equal((await service.book(context,bookingArgs(slot))).status,'pending');
  assert.equal(events.size,1);
  assert.equal(service.getForCall(context.callId)[0].status,'pending');
  const restartedBooking=new BookingService({db,calendar,now});
  const restarted=new ApprovedJobs({db,calendar,booking:restartedBooking,now});
  const another=restarted.approve(profile,'post-restart-source',spec);
  const anotherSlot=(await restarted.availability({...context,callId:'post-restart-call'},lookup(another))).slots[0];
  assert.equal(anotherSlot.start,'2026-11-23T11:30:00.000Z');
  assert.equal((await restarted.book(context,bookingArgs(slot))).status,'confirmed');
  assert.equal(events.size,2);
  assert.equal(writes.filter(write=>write.id==='resource-a').length,1);
  assert.equal(writes.filter(write=>write.id==='resource-b').length,1);
  assert.equal(booking.locks.size,0);
});

test('a lost success response recovers the existing resource events without writing duplicates', async t => {
  const {service,context,order,calendar,db,now,writes,events}=fixture(t);
  const insert=calendar.insertEvent;
  let lost=false;
  calendar.insertEvent=async(id,event)=>{const result=await insert(id,event);if(id==='resource-b'&&!lost){lost=true;throw new Error('Response lost after success');}return result;};
  const slot=(await service.availability(context,lookup(order))).slots[0];
  assert.equal((await service.book(context,bookingArgs(slot))).status,'pending');
  assert.equal(events.size,2);
  const restarted=new ApprovedJobs({db,calendar,booking:new BookingService({db,calendar,now}),now});
  assert.equal((await restarted.book(context,bookingArgs(slot))).status,'confirmed');
  assert.equal(writes.length,2);
});

test('changed or cancelled resource events require human review and are never silently recreated', async t => {
  const {service,context,order,events,writes}=fixture(t);
  const slot=(await service.availability(context,lookup(order))).slots[0];
  assert.equal((await service.book(context,bookingArgs(slot))).status,'confirmed');
  const first=events.values().next().value;
  first.status='cancelled';
  const retry=await service.book(context,bookingArgs(slot));
  assert.equal(retry.status,'pending');
  assert.equal(retry.needsReview,true);
  assert.equal(service.getForCall(context.callId)[0].needsReview,true);
  assert.equal((await service.book(context,bookingArgs(slot))).status,'pending');
  assert.equal(writes.length,2);
});
