import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultProfile,validateProfile} from '../src/validation.mjs';
import {buildPrompt,buildTools,buildAgentPayload} from '../src/conversation.mjs';
import {Store} from '../src/store.mjs';
import {BookingService} from '../src/calendar.mjs';

const fields=[{key:'project',label:'Project details',question:'What would you like help with?',required:true},{key:'preferences',label:'Preferences',question:'Any preferences we should know?',required:false}];
const settings=()=>({...defaultProfile(),workflow:'custom_workflow',workflowGoal:'Understand the project and book a consultation.',intakeFields:fields});

test('custom workflows validate bounded unique fields and retain generic defaults',()=>{
  const profile=validateProfile(settings());
  assert.equal(profile.intakeFields.length,2);
  assert.equal(profile.approvedBookingEnabled,false);
  assert.doesNotMatch(profile.services,/air.conditioning|removals/i);
  for(const bad of [{workflowGoal:''},{intakeFields:null},{intakeFields:[...fields,fields[0]]},{intakeFields:[{...fields[0],key:'bad.key'}]},{intakeFields:[{...fields[0],required:'true'}]},{intakeFields:[{...fields[0],question:'x'.repeat(301)}]},{approvedBookingEnabled:'true'}]) assert.throws(()=>validateProfile({...settings(),...bad}),error=>error.status===400);
});

test('workflow fields drive prompt, extraction and booking schema without granting arbitrary actions',()=>{
  const profile={...settings(),bookingEnabled:true,bookingCalendarId:'cal',approvedBookingEnabled:true};
  const prompt=buildPrompt(profile);
  assert.match(prompt,/Project details/);
  assert.match(prompt,/For a resolved FAQ/);
  assert.match(prompt,/Do not imitate a human identity/);
  assert.match(prompt,/company-approved/i);
  const tools=buildTools(profile,'https://example.com/api/webhooks/retell');
  const book=tools.find(tool=>tool.name==='book_appointment');
  assert.deepEqual(book.parameters.properties.intakeAnswers.required,['project']);
  assert.ok(book.parameters.required.includes('intakeAnswers'));
  assert.ok(!book.parameters.required.includes('postcode'));
  assert.ok(tools.some(tool=>tool.name==='book_approved_job'));
  const extracted=buildAgentPayload(profile,'llm',null,'voice').post_call_analysis_data;
  assert.ok(extracted.some(field=>field.name==='intake_project'));
  assert.ok(!extracted.some(field=>field.name==='origin_postcode'));
});

test('workflow edits do not alter old call requirements or another client’s extraction fields',()=>{
  const store=new Store(':memory:',{seed:false});
  try {
    const line=store.create(settings());
    const other=store.create({name:'Different client'});
    store.setPrepared(line.id,{agentId:'custom-agent',llmId:'llm',revision:1,version:0});
    store.update(line.id,{...line,intakeFields:[{key:'new_field',label:'New field',question:'New question?',required:true}]});
    store.recordCall({event:'call_analyzed',call:{call_id:'workflow-call',agent_id:'custom-agent',call_type:'phone_call',call_analysis:{custom_analysis_data:{caller_name:'Example',callback_number:'+442079460000',request:'Consultation',intake_project:'A new project'}}}});
    const job=store.jobs(line.id).jobs[0];
    assert.equal(job.intakeFields[0].key,'project');
    assert.equal(job.analysis.custom_analysis_data.intake_project,'A new project');
    assert.deepEqual(job.readiness.missing,[]);
    assert.deepEqual(store.jobs(other.id).jobs,[]);
    assert.equal(store.line(other.id).intakeFields.length,0);
    assert.equal(store.bookingProfile('custom-agent').intakeFields[0].key,'project');
  }finally{store.close();}
});

test('custom appointment booking requires configured answers, stores them in the event and needs no postcode',async()=>{
  const store=new Store(':memory:',{seed:false});
  try {
    const profile=store.create({...settings(),bookingEnabled:true,bookingCalendarId:'cal',bookingLeadHours:0,bookingWeekdays:'1,2,3,4,5,6,7'});
    const events=[];
    const calendar={busy:async()=>[],getEvent:async()=>null,insertEvent:async(_,event)=>{events.push(event);return {...event,status:'confirmed'};}};
    const service=new BookingService({db:store.db,calendar,now:()=>Date.parse('2026-11-24T07:00:00Z')});
    const ctx={callId:'call',agentId:'agent',profile};
    const slot=(await service.availability(ctx,{date:'2026-11-25'})).slots[0];
    const args={slotToken:slot.token,callerName:'Example',callbackNumber:'+442079460000',confirmed:true};
    await assert.rejects(service.book(ctx,args),/Project details/);
    await assert.rejects(service.book(ctx,{...args,intakeAnswers:{other:'Unexpected'}}),/requested details/);
    assert.equal(events.length,0);
    const booked=await service.book(ctx,{...args,intakeAnswers:{project:'Discuss a new project'}});
    assert.equal(booked.status,'confirmed');
    assert.match(events[0].description,/Project details: Discuss a new project/);
    assert.equal(events.length,1);
  }finally{store.close();}
});

test('switching away from a custom workflow preserves its draft fields without requiring them for booking',async()=>{
  const store=new Store(':memory:',{seed:false});
  try {
    const profile=store.create({...settings(),workflow:'receptionist',bookingEnabled:true,bookingCalendarId:'cal',bookingLeadHours:0});
    const calendar={busy:async()=>[],getEvent:async()=>null,insertEvent:async(_,event)=>({...event,status:'confirmed'})};
    const service=new BookingService({db:store.db,calendar,now:()=>Date.parse('2026-11-24T07:00:00Z')});
    const ctx={callId:'call',agentId:'agent',profile};
    assert.equal(service.context(ctx).config,service.context({...ctx,profile:{...profile,intakeFields:[]}}).config);
    assert.doesNotMatch(buildPrompt(profile),/Project details/);
    const slot=(await service.availability(ctx,{date:'2026-11-25'})).slots[0];
    const booked=await service.book(ctx,{slotToken:slot.token,callerName:'Example',callbackNumber:'+442079460000',confirmed:true});
    assert.equal(booked.status,'confirmed');
  }finally{store.close();}
});
