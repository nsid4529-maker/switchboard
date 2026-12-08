// Isolated rehearsal of the real request handlers. Never imports live credentials or listens on a port.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {createWorkflowFixture} from '../tests/helpers/crm-workflow-fixture.mjs';

export async function runHvacDemo() {
  const f=createWorkflowFixture({workspace:true});
  try {
    await f.onboard();
    const call=f.call('hvac-five-minute-demo'),read=()=>f.tool('customers/read','read_customer_record',{},call);
    const original=structuredClone(f.app.customers.record(f.line.id,f.customer.reference));
    assert.equal(f.app.connections.row(f.line.id),null,'This is the small-business workspace, not an external CRM');
    const withheld=(await read()).body;
    assert.equal(withheld.status,'not_requested');assert.equal(withheld.fields,undefined);
    assert.equal((await f.tool('customers/save','save_customer_record',{version:original.version,confirmed:true,changes:{preference:'Email'}},call)).status,403);
    const access=await f.tool('customers/access','request_customer_access',{mode:'existing',customerReference:f.customer.reference,confirmed:true},call);
    assert.equal(access.status,200);assert.equal(f.messages.length,1);assert.equal(f.messages[0].to,original.phone);
    const token=f.messages[0].body.match(/\/verify#([a-f0-9]{64})/)[1];
    await f.checked('/api/identity/approval','POST',{token},{cookie:''});
    assert.equal((await read()).body.status,'pending','Opening the link alone must not approve access');
    assert.equal((await f.checked('/api/identity/approval','POST',{token,confirmed:true},{cookie:''})).body.status,'verified');
    const before=(await read()).body;
    assert.equal(before.status,'verified');assert.deepEqual(before.writableFields,['preference']);
    const changes={version:before.version,confirmed:true,changes:{preference:'Email'}};
    const saved=await f.tool('customers/save','save_customer_record',changes,call);
    assert.equal(saved.body.status,'updated',JSON.stringify(saved));
    assert.deepEqual((await f.tool('customers/save','save_customer_record',changes,call)).body,saved.body);
    const after=f.app.customers.record(f.line.id,f.customer.reference);
    assert.deepEqual(after.value.fields,{...original.value.fields,preference:'Email'});
    assert.equal(after.phone,original.phone);assert.equal(after.reference,original.reference);assert.equal(after.customer_key,original.customer_key);assert.equal(after.version,original.version+1);
    assert.equal((await read()).body.fields.preference,'Email','Fresh readback must confirm the saved preference');
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM customer_changes WHERE call_id=?').get(call.call_id).n,1);
    const date=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
    const availability=await f.tool('calendar/availability','check_availability',{date},call);
    assert.equal(availability.status,200,JSON.stringify(availability));assert.ok(availability.body.slots.length);
    const args={slotToken:availability.body.slots[0].token,callerName:'Alex Demo',callbackNumber:original.phone,confirmed:true};
    const booking=await f.tool('calendar/book','book_appointment',args,call);
    assert.equal(booking.body.status,'confirmed',JSON.stringify(booking));
    assert.equal((await f.tool('calendar/book','book_appointment',args,call)).body.eventId,booking.body.eventId);assert.equal(f.events.size,1);
    const event=f.events.get(booking.body.eventId);assert.ok(event);assert.match(event.description,new RegExp(f.customer.reference));
    const requested=await f.tool('email/request','request_email',{cancel:false,confirmed:true,email:'alex@example.test',kind:'appointment'},call);
    assert.equal(requested.body.status,'simulated_request');assert.equal(f.app.email.get(call.call_id).status,'requested');
    const ended={event:'call_ended',call:{...call,call_status:'ended',end_timestamp:Date.now(),disconnection_reason:'user_hangup'}};
    assert.equal((await f.webhook(ended)).status,200);await f.app.email.run();
    const provisional=f.app.workspace.requests(f.line.id);assert.equal(provisional.length,1);assert.equal(provisional[0].callbackStatus,'pending');assert.equal(provisional[0].awaitingAnalysis,true);
    assert.equal(f.app.email.get(call.call_id).status,'requested','Call ending alone does not invent an analysed confirmation');
    const analysed={...ended,event:'call_analyzed',call:{...ended.call,call_analysis:{call_summary:'Fictional caller updated contact preference to email and booked a telephone assessment.',custom_analysis_data:{call_outcome:'resolved'}}}};
    assert.equal((await f.webhook(analysed)).status,200);await f.app.email.run();
    assert.equal((await f.webhook(analysed)).status,200);await f.app.email.run();
    const outbox=(await f.checked('/api/email/outbox?lineId='+f.line.id)).body.items;
    assert.equal(outbox.length,1);assert.equal(outbox[0].status,'simulated');assert.match(outbox[0].body,new RegExp(booking.body.eventId));
    assert.equal(outbox[0].to,'alex@example.test');
    assert.equal(f.transport.state.calls.length,0,'No external CRM adapter is used by the workspace rehearsal');
    const requests=f.app.workspace.requests(f.line.id);assert.equal(requests.length,1);assert.equal(requests[0].customerReference,f.customer.reference);assert.equal(requests[0].booking.eventId,booking.body.eventId);assert.equal(requests[0].callbackStatus,'not_required');assert.equal(requests[0].awaitingAnalysis,false);
    assert.equal((await read()).status,403,'Ending the call revokes access');
    return {result:'PASS',mode:'isolated synthetic rehearsal; no live calls, texts, calendar or email delivery',company:f.company.name,workspace:'Switchboard local customer records',checks:{privateDataWithheldBeforeApproval:true,approvalPreviewDoesNotVerify:true,verifiedThroughCapturedSmsLink:true,onlyContactPreferenceChanged:true,verificationMobileAndCustomerKeyUnchanged:true,duplicateUpdateWrites:1,duplicateBookingEvents:f.events.size,duplicateWebhookEmails:outbox.length,requestLinkedToVerifiedCustomer:true,provisionalCallbackClearedAfterResolvedAnalysis:true,accessRevokedAfterHangup:true},before:original.value.fields,after:after.value.fields,appointment:{eventId:booking.body.eventId,start:event.start,end:event.end},email:{status:outbox[0].status,to:outbox[0].to,subject:outbox[0].subject,body:outbox[0].body},cleanup:'In-memory database and captured providers discarded after each run'};
  } finally {await f.close();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await runHvacDemo(),null,2));
}
