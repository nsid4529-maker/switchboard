// Exercise real request handlers with synthetic data and in-memory external services.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {products} from '../src/products.mjs';
import {createWorkflowFixture} from '../tests/helpers/crm-workflow-fixture.mjs';

export async function runProductDemo(productId) {
  const product=products.find(item=>item.id===productId);
  if(!product)throw new Error('Choose surveying, removals or accounting.');
  const f=createWorkflowFixture({workspace:true});
  try {
    await f.onboard();
    await f.checked(f.base,'PUT',{revision:f.line.revision,...product.profile,businessName:`Fictional ${product.name}`,bookingEnabled:true,bookingCalendarId:'northstar-demo-calendar',bookingWeekdays:'1,2,3,4,5,6,7',bookingLeadHours:0,emailMode:'simulated'});
    const agentId=`fictional-${product.id}-agent`;
    f.store.setPrepared(f.line.id,{agentId,revision:f.line.revision,version:0});
    const runtime=f.app.calendarFor(f.company.id);
    runtime.booking.now=()=>Date.parse('2030-01-07T08:00:00Z');
    const call={...f.call(`${product.id}-workflow-demo`),agent_id:agentId};
    const original=structuredClone(f.app.customers.record(f.line.id,f.customer.reference));
    assert.equal((await f.tool('customers/read','read_customer_record',{},call)).body.fields,undefined);
    await f.verify(call);
    assert.equal((await f.tool('customers/read','read_customer_record',{},call)).body.status,'verified');
    assert.equal(f.messages.length,1);
    assert.equal(f.messages[0].to,original.phone);
    const availability=await f.tool('calendar/availability','check_availability',{date:'2030-01-08'},call);
    assert.equal(availability.status,200,JSON.stringify(availability));
    assert.ok(availability.body.slots.length);
    const bookingArgs={slotToken:availability.body.slots[0].token,callerName:original.value.fields.name,callbackNumber:original.phone,intakeAnswers:product.sample.answers,confirmed:true};
    const booking=await f.tool('calendar/book','book_appointment',bookingArgs,call);
    assert.equal(booking.body.status,'confirmed',JSON.stringify(booking));
    assert.equal((await f.tool('calendar/book','book_appointment',bookingArgs,call)).body.eventId,booking.body.eventId);
    assert.equal(f.events.size,1);
    const event=f.events.get(booking.body.eventId);
    assert.ok(event);
    assert.match(event.summary,/telephone/i);
    for(const field of product.profile.intakeFields)assert.ok(event.description.includes(`${field.label}: ${product.sample.answers[field.key] || 'Not supplied'}`));

    const email=await f.tool('email/request','request_email',{cancel:false,confirmed:true,email:'alex@example.test',kind:'appointment'},call);
    assert.equal(email.body.status,'simulated_request');
    const ended={event:'call_ended',call:{...call,call_status:'ended',end_timestamp:Date.now(),disconnection_reason:'user_hangup'}};
    assert.equal((await f.webhook(ended)).status,200);
    await f.app.email.run();
    const provisional=f.app.workspace.requests(f.line.id);
    assert.equal(provisional.length,1);
    assert.equal(provisional[0].awaitingAnalysis,true);
    assert.equal(provisional[0].callbackStatus,'pending');
    const analysed={...ended,event:'call_analyzed',call:{...ended.call,call_analysis:{call_summary:`Fictional ${product.name} enquiry; telephone consultation booked; team review still requested.`,custom_analysis_data:{request:`${product.name} enquiry`,call_outcome:'needs_callback',callback_number:original.phone,...Object.fromEntries(Object.entries(product.sample.answers).map(([key,value])=>['intake_'+key,value]))}}}};
    assert.equal((await f.webhook(analysed)).status,200);
    await f.app.email.run();
    assert.equal((await f.webhook(analysed)).status,200);
    await f.app.email.run();
    const requests=f.app.workspace.requests(f.line.id);
    assert.equal(requests.length,1);
    const request=requests[0],savedBooking=structuredClone(request.booking);
    assert.deepEqual(request.intakeFields,product.profile.intakeFields);
    assert.deepEqual(request.intakeAnswers,product.sample.answers);
    assert.equal(request.customerReference,f.customer.reference);
    assert.equal(request.awaitingAnalysis,false);
    assert.equal(request.callbackStatus,'pending');
    assert.equal(request.booking.eventId,booking.body.eventId);
    const path=f.base+'/workspace/requests/'+request.id;
    const assigned=(await f.checked(path,'PUT',{version:request.version,title:request.title,notes:request.notes,status:'in_progress',assignee:'Demo office team',callbackStatus:'pending',callbackDueAt:'2030-01-08T15:00:00Z',callbackOutcome:'no_answer'})).body.request;
    assert.equal(assigned.callbackStatus,'pending');
    assert.deepEqual(assigned.intakeAnswers,product.sample.answers);
    assert.deepEqual(assigned.booking,savedBooking);
    const completed=(await f.checked(path,'PUT',{version:assigned.version,title:assigned.title,notes:assigned.notes,status:'done',assignee:assigned.assignee,callbackStatus:'completed',callbackOutcome:'reached'})).body.request;
    assert.equal(completed.callbackStatus,'completed');
    assert.equal(completed.callbackOutcome,'reached');
    assert.deepEqual(completed.booking,savedBooking);
    assert.deepEqual(completed.intakeAnswers,product.sample.answers);
    assert.equal((await f.webhook(ended)).status,200);
    assert.equal((await f.webhook(analysed)).status,200);
    await f.app.email.run();
    assert.deepEqual(f.app.workspace.request(f.line.id,request.id),completed,'Repeated webhooks must not reopen the completed follow-up');
    assert.equal(f.app.workspace.requests(f.line.id).length,1);
    assert.equal(f.events.size,1);
    const outbox=(await f.checked('/api/email/outbox?lineId='+f.line.id)).body.items;
    assert.equal(outbox.length,1);
    assert.equal(outbox[0].status,'simulated');
    assert.ok(outbox[0].body.includes(booking.body.eventId));
    assert.equal((await f.tool('customers/read','read_customer_record',{},call)).status,403);
    assert.deepEqual(f.app.customers.record(f.line.id,f.customer.reference),original,'Enquiry details must not silently change the customer record');
    assert.equal(f.transport.state.calls.length,0);
    return {result:'PASS',product:product.id,name:product.name,mode:'Synthetic request-handler rehearsal; no actual AI conversation, phone call or message delivery',checks:{callerVerifiedThroughCapturedLink:true,structuredIntakeSaved:true,customerRecordUnchanged:true,calendarEvents:1,requests:1,simulatedEmails:1,duplicateSideEffectsPrevented:true,callbackAssigned:true,noAnswerRemainsPending:true,callbackCompletedWithoutChangingBooking:true,lateWebhookPreservesCompletion:true,accessRevokedAfterHangup:true},intakeAnswers:completed.intakeAnswers,appointment:{service:booking.body.service || product.profile.bookingService,start:booking.body.start,status:booking.body.status},followUp:{status:completed.callbackStatus,outcome:completed.callbackOutcome,simulatedBy:'Demo operator action'},email:{status:outbox[0].status,to:outbox[0].to},cleanup:'In-memory database and captured providers discarded after each run'};
  }finally{await f.close();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const selected=process.argv[2] ? [process.argv[2]] : products.map(product=>product.id);
  const results=[];
  for(const id of selected)results.push(await runProductDemo(id));
  console.log(JSON.stringify(results,null,2));
}
