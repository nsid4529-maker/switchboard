import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkflowFixture} from './helpers/crm-workflow-fixture.mjs';

async function fixture(t){const f=createWorkflowFixture();t.after(()=>f.close());await f.onboard();return f;}
const read=(f,call)=>f.tool('customers/read','read_customer_record',{},call);
const save=(f,args,call)=>f.tool('customers/save','save_customer_record',args,call);

test('company onboarding to verified Zoho update and linked appointment through actual HTTP routes',async t=>{
 const f=await fixture(t),call=f.call();
 assert.deepEqual((await f.request('/api/voices')).body.voices,[]);
 assert.equal((await f.request('/api/calendar/connect','POST',{})).status,503,'Local demonstration cannot start real Google OAuth');
 assert.equal((await f.request(f.base+'/connection','GET',undefined,{cookie:''})).status,401);
 assert.equal((await f.tool('customers/read','read_customer_record',{},call,false)).status,401);
 const pending=await read(f,call);assert.equal(pending.body.status,'not_requested');assert.equal(pending.body.fields,undefined);
 assert.equal((await save(f,{confirmed:true,version:1,changes:{preference:'Evenings'}},call)).status,403);assert.equal(f.transport.state.writes,0);
 const requested=await f.tool('customers/access','request_customer_access',{mode:'existing',customerReference:f.transport.state.record.id,confirmed:true},call);assert.equal(requested.status,200);
 assert.equal(f.messages.length,1);assert.equal(f.messages[0].to,'+447700900001');
 assert.doesNotMatch(JSON.stringify(requested.body),/Alex|Demo|Morning contact|[a-f0-9]{64}/);
 const token=f.messages[0].body.match(/\/verify#([a-f0-9]{64})/)[1];
 assert.equal((await f.request('/api/identity/approval','POST',{token},{cookie:''})).status,200);
 assert.equal((await read(f,call)).body.status,'pending','Previewing approval must not verify');
 assert.equal((await f.request('/api/identity/approval','POST',{token,confirmed:true},{cookie:''})).body.status,'verified');
 const verified=(await read(f,call)).body;assert.equal(verified.status,'verified');assert.equal(verified.fields.preference,'Morning contact preferred');
 assert.equal(verified.fields.private,undefined);assert.deepEqual(verified.writableFields,['preference']);assert.match(verified.writeVersion,/^[a-f0-9]{64}$/);
 const args={version:verified.version,writeVersion:verified.writeVersion,confirmed:true,changes:{preference:'Please call after 4 pm'}};
 assert.equal((await save(f,{...args,confirmed:false},call)).status,400);assert.equal(f.transport.state.writes,0);
 assert.equal((await save(f,{...args,changes:{last_name:'Unauthorized'}},call)).status,400);assert.equal(f.transport.state.writes,0);
 const saved=await save(f,args,call);assert.equal(saved.status,200,JSON.stringify(saved));assert.equal(saved.body.status,'updated');
 assert.equal(f.transport.state.writes,1);assert.equal(f.transport.state.record.Description,'Please call after 4 pm');
 assert.equal((await read(f,call)).body.fields.preference,'Please call after 4 pm');
 assert.equal(f.app.customers.record(f.line.id,f.transport.state.record.id).value.fields.preference,'Please call after 4 pm');
 const retried=await save(f,args,call);assert.equal(retried.status,200);assert.deepEqual(retried.body,saved.body);assert.equal(f.transport.state.writes,1);
 assert.equal((await save(f,{...args,changes:{preference:'Another instruction'}},call)).status,409);assert.equal(f.transport.state.writes,1);
 const date=new Date(Date.now()+3*86400000).toISOString().slice(0,10),offer=await f.tool('calendar/availability','check_availability',{date},call);
 assert.equal(offer.status,200,JSON.stringify(offer));assert.ok(offer.body.slots.length);
 const booking={slotToken:offer.body.slots[0].token,callerName:'Alex Demo',callbackNumber:'+447700900001',confirmed:true};
 const booked=await f.tool('calendar/book','book_appointment',booking,call);assert.equal(booked.body.status,'confirmed');
 assert.equal((await f.tool('calendar/book','book_appointment',booking,call)).body.eventId,booked.body.eventId);assert.equal(f.events.size,1);
 assert.match([...f.events.values()][0].description,/Customer reference: 7000000000001/);
 const final=(await read(f,call)).body;assert.equal(final.appointments.length,1);assert.equal(final.appointments[0].status,'confirmed');
 assert.doesNotMatch(JSON.stringify([verified,saved.body,final]),/fictional-secret|fictional-refresh|Private team-only/);
});

test('provider conflict preserves the CRM and does not confirm or duplicate a write',async t=>{
 const f=await fixture(t),call=await f.verify(),record=(await read(f,call)).body;
 f.transport.state.mode='conflict';
 const args={version:record.version,writeVersion:record.writeVersion,confirmed:true,changes:{preference:'Afternoon'}};
 const result=await save(f,args,call);assert.equal(result.status,409,JSON.stringify(result));
 assert.equal(f.transport.state.record.Description,'Morning contact preferred');assert.equal(f.transport.state.writes,1);
 await save(f,args,call);assert.equal(f.transport.state.writes,1,'Exact retry must not replay a provider mutation');
 f.transport.state.mode='normal';const refreshed=(await read(f,call)).body;
 assert.notEqual(refreshed.writeVersion,record.writeVersion,'A reviewed retry needs a fresh server-issued attempt token');
 const reviewed=await save(f,{...args,version:refreshed.version,writeVersion:refreshed.writeVersion},call);
 assert.equal(reviewed.body.status,'updated');assert.equal(f.transport.state.writes,2);assert.equal(f.transport.state.record.Description,'Afternoon');
});

test('accepted update with lost provider response remains unknown and is never replayed',async t=>{
 const f=await fixture(t),call=await f.verify(),record=(await read(f,call)).body;
 f.transport.state.mode='lost-response';
 const args={version:record.version,writeVersion:record.writeVersion,confirmed:true,changes:{preference:'Email first'}};
 const result=await save(f,args,call);assert.equal(result.status,200,JSON.stringify(result));assert.equal(result.body.status,'needs_review');assert.equal(result.body.needsReview,true);
 assert.equal(f.transport.state.record.Description,'Email first');assert.equal(f.transport.state.writes,1);
 assert.equal(f.app.customers.record(f.line.id,f.transport.state.record.id).value.fields.preference,'Morning contact preferred','Unknown write must not update the local snapshot');
 f.transport.state.mode='normal';const retry=await save(f,args,call);assert.deepEqual(retry.body,result.body);assert.equal(f.transport.state.writes,1);
 assert.equal((await save(f,{...args,changes:{preference:'Different'}},call)).status,409);
 const current=(await read(f,call)).body;assert.equal(current.fields.preference,'Email first','Fresh source reads remain authoritative without rewriting an unknown receipt');
 const nextCall=await f.verify(f.call('another-verified-call')),next=(await read(f,nextCall)).body;
 const blocked=await save(f,{version:next.version,writeVersion:next.writeVersion,confirmed:true,changes:{preference:'Please phone instead'}},nextCall);
 assert.equal(blocked.status,409,'An uncertain record must remain quarantined across calls');assert.equal(f.transport.state.writes,1);
});
