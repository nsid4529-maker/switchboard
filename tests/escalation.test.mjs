import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultProfile, validateProfile} from '../src/validation.mjs';
import {buildPrompt, buildTools, buildAgentPayload} from '../src/conversation.mjs';
import {escalationDefaults, escalationForCall, hasTransferRoute} from '../src/escalation.mjs';
import {handoffRecipient} from '../src/sms.mjs';
import {Store} from '../src/store.mjs';

const owner = '+447700900555', desk = '+442079460002';
const callbackOnly = {escalationPersonAction:'callback', escalationUrgentAction:'callback', escalationComplaintAction:'callback', escalationUnansweredAction:'callback'};

test('per-line escalation actions and unanswered limit validate without changing legacy defaults', () => {
  const old = defaultProfile();
  for (const key of Object.keys(escalationDefaults)) delete old[key];
  const migrated = validateProfile(old);
  for (const [key,value] of Object.entries(escalationDefaults)) assert.equal(migrated[key],value);
  assert.equal(validateProfile({...old,ownerAlertNumber:owner,escalationUrgentAction:'urgent_alert',unansweredQuestionLimit:3}).unansweredQuestionLimit,3);
  for (const bad of [{escalationPersonAction:'anything'}, {escalationUrgentAction:'urgent_alert'}, {escalationComplaintAction:true}, {unansweredQuestionLimit:0}, {unansweredQuestionLimit:6}, {unansweredQuestionLimit:1.5}, {unansweredQuestionLimit:'2'}]) {
    assert.throws(()=>validateProfile({...old,...bad}), error=>error.status===400);
  }
});

test('server escalation uses the configured action and enforces the unanswered threshold', () => {
  const settings = {...escalationDefaults,escalationUrgentAction:'urgent_alert',escalationUnansweredAction:'urgent_alert',unansweredQuestionLimit:3};
  assert.deepEqual(escalationForCall({escalation_trigger:'urgent'},settings),{trigger:'urgent',action:'urgent_alert',urgent:true});
  assert.deepEqual(escalationForCall({escalation_trigger:'person',action:'urgent_alert',urgent:true},settings),{trigger:'person',action:'transfer',urgent:false});
  for (const escalation_trigger of [undefined, 'none', 'urgent_alert', '__proto__', {}]) assert.equal(escalationForCall({escalation_trigger},settings),null);
  for (const unanswered_question_count of [undefined, '2', '3x', '-1', 3]) assert.equal(escalationForCall({escalation_trigger:'unanswered',unanswered_question_count},settings),null);
  assert.equal(escalationForCall({escalation_trigger:'unanswered',unanswered_question_count:'3'},settings).urgent,true);
  assert.equal(escalationForCall({escalation_trigger:'urgent'},{escalationUrgentAction:'invented'}),null);
});

test('prompt applies all line rules while protecting emergencies, agreement and honest fallbacks', () => {
  const settings = {...defaultProfile(),escalationPhone:desk,ownerAlertNumber:owner,escalationUrgentAction:'urgent_alert',escalationComplaintAction:'transfer',unansweredQuestionLimit:3};
  const prompt = buildPrompt(settings,{handoffNotes:true});
  assert.match(prompt, /"urgent":"urgent_alert"/);
  assert.match(prompt, /"complaint":"transfer"/);
  assert.match(prompt, /3 distinct business questions remain unanswered/);
  assert.match(prompt, /not intake questions you ask, repeated wording, silence or misheard audio/);
  assert.match(prompt, /obtain explicit agreement before using it/);
  assert.match(prompt, /Immediate danger always takes priority/);
  assert.match(prompt, /Never delay that advice for questions, a business transfer or an alert/);
  assert.match(prompt, /Never claim the alert was sent or delivered/);
  assert.match(buildPrompt(defaultProfile()), /There is no live transfer available/);
  const fields = buildAgentPayload(settings,'llm',null,'voice').post_call_analysis_data;
  assert.match(fields.find(field=>field.name==='escalation_trigger').description,/at least 3 distinct business questions/);
  assert.match(fields.find(field=>field.name==='unanswered_question_count').description,/integer digits/);
});

test('callback-only rules physically omit transfer and note tools even when a number remains configured', () => {
  const settings = {...defaultProfile(),...callbackOnly,escalationPhone:desk,ownerAlertNumber:owner};
  assert.equal(hasTransferRoute(settings),false);
  assert.equal(handoffRecipient(settings),'');
  const tools = buildTools(settings,'https://example.com/api/webhooks/retell',{handoffNotes:true});
  assert.equal(tools.some(tool=>['transfer_to_team','send_handoff_note'].includes(tool.name)),false);
  assert.doesNotMatch(buildPrompt(settings,{handoffNotes:true}),/call send_handoff_note/);
});

test('stored call urgency uses its prepared policy and keeps a conflicting resolved call visible', t => {
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const line = store.update(store.lines()[0].id,{...store.lines()[0],ownerAlertNumber:owner,escalationUrgentAction:'urgent_alert'});
  store.setPrepared(line.id,{agentId:'urgent-policy',revision:line.revision});
  store.update(line.id,{revision:line.revision,escalationUrgentAction:'callback'});
  const call=store.recordCall({event:'call_analyzed',call:{call_id:'urgent-call',agent_id:'urgent-policy',call_type:'phone_call',direction:'inbound',from_number:'+447700900123',call_analysis:{custom_analysis_data:{escalation_trigger:'urgent',call_outcome:'resolved',request:'Needs help today'}}}});
  assert.equal(call.escalation.urgent,true);
  const job=store.jobs(line.id).jobs[0];
  assert.equal(job.escalation.urgent,true);
  assert.equal(job.needsFollowUp,true);
  assert.equal(job.outcome,'needs_callback');
  assert.equal(store.jobs(line.id).metrics.resolved,0);
});
