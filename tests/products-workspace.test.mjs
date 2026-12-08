import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkflowFixture} from './helpers/crm-workflow-fixture.mjs';
import {requestFollowUp} from '../public/workspace.js';

test('workflow templates are tenant-scoped, explicit, revision checked and draft-only',async()=>{
  const f=createWorkflowFixture({workspace:true});
  try {
    await f.onboard();
    const line=(await f.checked('/api/lines','POST',{name:'New product draft'})).body.line;
    const base=`/api/lines/${line.id}/workspace/products`;
    assert.equal((await f.checked(base)).body.products.length,3);
    assert.equal((await f.request(base,'POST',{productId:'surveying',revision:1,confirmed:false})).status,400);
    const applied=(await f.checked(base,'POST',{productId:'surveying',revision:1,confirmed:true})).body.line;
    assert.equal(applied.workflow,'custom_workflow');assert.equal(applied.bookingEnabled,false);assert.equal(applied.live,null);
    assert.ok(applied.intakeFields.some(field=>field.key==='property_address'));
    assert.equal((await f.request(base,'POST',{productId:'removals',revision:1,confirmed:true})).status,409);
    const other=f.store.create({name:'Another company'},'different-company');
    for(const method of ['GET','POST'])assert.equal((await f.request(`/api/lines/${other.id}/workspace/products`,method,method==='POST'?{productId:'surveying',revision:1,confirmed:true}:undefined)).status,404);
    assert.equal((await f.request(f.base+'/workspace/products','POST',{productId:'surveying',revision:f.line.revision,confirmed:true})).status,409);
    await f.checked(`/api/lines/${line.id}/workspace/customers`,'POST',{version:0,phone:'+447700900111',fields:{name:'Synthetic prospect'}});
    assert.equal((await f.request(base,'POST',{productId:'removals',revision:applied.revision,confirmed:true})).status,409);
  } finally {await f.close();}
});

test('follow-up draft distinguishes missing answers and unconfirmed appointments',()=>{
  const request={title:'Survey enquiry',intakeFields:[{key:'address',label:'Property address'},{key:'deadline',label:'Deadline'}],intakeAnswers:{address:'14 Fictional Lane'}};
  const draft=requestFollowUp('Example company',request);
  assert.match(draft.body,/14 Fictional Lane/);assert.match(draft.body,/Not supplied — team to clarify/);assert.match(draft.body,/No appointment or service delivery has been confirmed/);
  assert.doesNotMatch(requestFollowUp('Example company',{...request,booking:{status:'pending'}}).body,/Confirmed appointment:/);
  assert.match(requestFollowUp('Example company',{...request,booking:{status:'confirmed',service:'Telephone consultation',start:'2026-12-14T10:00:00Z',timezone:'Europe/London'}}).body,/Confirmed appointment: Telephone consultation/);
});
