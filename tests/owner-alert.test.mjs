import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {OwnerAlertService, ownerAlertText} from '../src/sms.mjs';
import {validateProfile, defaultProfile} from '../src/validation.mjs';
import {buildAgentPayload} from '../src/conversation.mjs';

const sid = `SM${'2'.repeat(32)}`;
const owner = '+447700900555';
const caller = '+447700900123';

function fixture(t, {ownerAlertNumber = owner, workflow = 'receptionist', sender: overrides = {}, settings = {}} = {}) {
  let time = Date.parse('2026-11-24T12:00:00Z');
  const sent = [];
  const store = new Store(':memory:');
  let line = store.lines()[0];
  line = store.update(line.id, {revision:line.revision, ownerAlertNumber, workflow, name:'Acme Removals line', businessName:'Acme Removals', ...settings});
  store.setPrepared(line.id, {agentId:'alert-agent', revision:line.revision});
  const sender = {configured:true, send:async (to, body) => { sent.push({to, body}); return {providerId:sid, status:'accepted'}; }, delivery:async () => ({providerId:sid, status:'delivered'}), ...overrides};
  const alerts = new OwnerAlertService({db:store.db, sender, baseUrl:'https://switchboard.example', now:() => time});
  t.after(async () => { await alerts.stop(); store.close(); });
  let n = 0;
  function call(fields = {}, data = {}) {
    return store.recordCall({event:'call_analyzed', call:{call_id:`alert_${n++}`, agent_id:'alert-agent', call_type:'phone_call', direction:'inbound', from_number:caller, end_timestamp:time,
      call_analysis:{call_summary:'Caller wants a quote for a two-bed move.', custom_analysis_data:{caller_name:'Sam', callback_number:caller, request:'Quote for a two-bed move next month', call_outcome:'needs_callback', ...fields}}, ...data}});
  }
  return {store, alerts, sender, sent, call, profile:() => store.profileSnapshot('alert-agent'), advance:ms => { time += ms; }};
}

test('actionable call alerts the owner once with a callable number and AI-unverified label', async t => {
  const f = fixture(t);
  const c = f.call();
  const queued = f.alerts.enqueue(c, f.profile());
  assert.equal(queued.status, 'pending');
  assert.equal(queued.to, owner);
  assert.match(queued.body, /Acme Removals line: new call needs follow-up/);
  assert.match(queued.body, /Sam · Call \+447700900123/);
  assert.match(queued.body, /Request: Quote for a two-bed move/);
  assert.match(queued.body, /AI summary, unverified\. https:\/\/switchboard\.example\//);
  assert.match(queued.body, /Reply STOP to unsubscribe\.$/);
  await Promise.all([f.alerts.run(), f.alerts.run()]);
  f.alerts.enqueue(c, f.profile()); await f.alerts.run();
  assert.equal(f.sent.length, 1);
  assert.equal(f.alerts.get(c.id).status, 'accepted');
  f.advance(31000); await f.alerts.run();
  assert.equal(f.alerts.get(c.id).status, 'delivered');
});

test('unknown or missing outcome still alerts, so an unclassified call is never silently dropped', async t => {
  const f = fixture(t);
  assert.equal(f.alerts.enqueue(f.call({call_outcome:undefined}), f.profile()).status, 'pending');
  assert.equal(f.alerts.enqueue(f.call({call_outcome:'maybe'}), f.profile()).status, 'pending');
  const hangUp = f.alerts.enqueue(f.call({caller_name:'', callback_number:'', request:'', call_outcome:''}, {call_analysis:{custom_analysis_data:{}}}), f.profile());
  assert.equal(hangUp.status, 'pending');
  assert.match(hangUp.body, /Name not given · Call \+447700900123/);
  assert.match(hangUp.body, /Request unclear/);
});

test('resolved, spam, browser, withheld-without-request, stale and unconfigured calls do not alert', async t => {
  const f = fixture(t);
  for (const [fields, data] of [
    [{call_outcome:'resolved'}, {}], [{call_outcome:'Spam'}, {}],
    [{}, {call_type:'web_call'}], [{}, {direction:'outbound'}],
    [{request:'', callback_number:''}, {from_number:'', call_analysis:{custom_analysis_data:{call_outcome:'needs_callback'}}}],
    [{}, {end_timestamp:Date.parse('2026-11-24T10:00:00Z')}], [{}, {end_timestamp:undefined}],
  ]) assert.equal(f.alerts.enqueue(f.call(fields, data), f.profile()).status, 'skipped');
  f.sender.configured = false;
  assert.equal(f.alerts.enqueue(f.call(), f.profile()).status, 'skipped');
  f.sender.configured = true;
  await f.alerts.run();
  assert.equal(f.sent.length, 0);
});

test('no alert number, no snapshot or test-prepared agent means no owner alert', async t => {
  const f = fixture(t, {ownerAlertNumber:''});
  assert.equal(f.alerts.enqueue(f.call(), f.profile()), null);
  assert.equal(f.alerts.enqueue(f.call(), null), null);
  const g = fixture(t);
  const line = g.store.lines()[0];
  g.store.setPrepared(line.id, {agentId:'test-agent', revision:line.revision}, 'testPrepared');
  assert.equal(g.store.profileSnapshot('test-agent').ownerAlertNumber, '');
});

test('withheld caller with a stated callback number alerts using that number', async t => {
  const f = fixture(t);
  const c = f.call({callback_number:'+447700900999'}, {from_number:''});
  assert.equal(c.fromNumber, 'Withheld');
  const queued = f.alerts.enqueue(c, f.profile());
  assert.equal(queued.status, 'pending');
  assert.match(queued.body, /Call \+447700900999/);
});

test('owner alerts never label malformed extracted callback text as a callable number', t => {
  const f = fixture(t);
  for (const callback_number of ['not provided', '07700900123', 'https://example.com', {number:caller}]) {
    const queued = f.alerts.enqueue(f.call({callback_number}, {from_number:''}), f.profile());
    assert.equal(queued.status, 'pending');
    assert.match(queued.body, /No callable number/);
    assert.doesNotMatch(queued.body, /Call not provided|Call 077009|Call https|Call \[object/);
  }
});

test('urgent alerts use the frozen line action and cannot be hidden by a conflicting AI outcome', async t => {
  const f = fixture(t, {settings:{escalationUrgentAction:'urgent_alert'}});
  const line = f.store.lines()[0];
  f.store.update(line.id, {revision:line.revision, escalationUrgentAction:'callback'});
  for (const call_outcome of ['needs_callback', 'resolved', 'spam']) {
    const queued = f.alerts.enqueue(f.call({escalation_trigger:'urgent', call_outcome}), f.profile());
    assert.equal(queued.status, 'pending');
    assert.match(queued.body, /URGENT: new call needs follow-up/);
    assert.match(queued.body, /Escalation: Urgent request/);
  }
  const transferred = f.alerts.enqueue(f.call({escalation_trigger:'urgent'}, {disconnection_reason:'call_transfer'}), f.profile());
  assert.equal(transferred.status, 'pending');
  const ordinary = f.alerts.enqueue(f.call({escalation_trigger:'complaint', escalation_action:'urgent_alert', urgent:true}), f.profile());
  assert.doesNotMatch(ordinary.body, /URGENT:/);
  await f.alerts.run();
  assert.equal(f.sent.length,5);
});

test('uncertain send is never retried automatically', async t => {
  const f = fixture(t, {sender:{send:async () => { throw new Error('network'); }}});
  const c = f.call();
  f.alerts.enqueue(c, f.profile());
  await f.alerts.run();
  assert.equal(f.alerts.get(c.id).status, 'unknown');
  f.advance(120000); await f.alerts.run();
  assert.equal(f.alerts.get(c.id).status, 'unknown');
});

test('owner alert number is validated and must differ from the line', () => {
  const base = defaultProfile();
  assert.equal(validateProfile({...base, ownerAlertNumber:owner}).ownerAlertNumber, owner);
  assert.equal(validateProfile(base).ownerAlertNumber, '');
  for (const bad of ['07700900555', '+442079460123', '+4477009005', 'call me'])
    assert.throws(() => validateProfile({...base, ownerAlertNumber:bad}), /owner alert number/);
  assert.throws(() => validateProfile({...base, phoneNumber:owner, ownerAlertNumber:owner}), /not to this line/);
});

test('alert text stays short and caps extracted fields', () => {
  const body = ownerAlertText({fromNumber:caller, analysis:{custom_analysis_data:{caller_name:'x'.repeat(500), request:'y'.repeat(2000), callback_number:caller}}}, {name:'Line'});
  assert.ok(body.length < 400, body.length);
});

test('extraction schema asks for a conservative call outcome on every workflow', () => {
  for (const workflow of ['receptionist', 'callback', 'removals_enquiry']) {
    const field = buildAgentPayload({...defaultProfile(), workflow, revision:1, id:'x', name:'n'}, 'llm', null, 'voice').post_call_analysis_data.find(item => item.name === 'call_outcome');
    assert.ok(field);
    assert.match(field.description, /When unsure, use needs_callback/);
  }
});

test('inbox readiness depends on workflow and outcome; withheld phone callers are not labelled browser tests', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const [receptionist, callback] = store.lines();
  const removals = store.update(callback.id, {revision:callback.revision, workflow:'removals_enquiry'});
  store.setPrepared(receptionist.id, {agentId:'r', revision:receptionist.revision});
  store.setPrepared(removals.id, {agentId:'m', revision:removals.revision});
  const add = (id, agent, fields, extra = {}) => store.recordCall({event:'call_analyzed', call:{call_id:id, agent_id:agent, call_type:'phone_call', direction:'inbound', from_number:'', call_analysis:{custom_analysis_data:fields}, ...extra}});
  add('faq', 'r', {request:'Opening hours, answered', call_outcome:'resolved'});
  add('cb', 'r', {request:'Call me back', call_outcome:'needs_callback'});
  add('move', 'm', {caller_name:'A', callback_number:caller, request:'Move', call_outcome:'needs_callback'});
  add('legacy', 'r', {request:'Old call without outcome'});
  const byId = Object.fromEntries(store.jobs().jobs.map(job => [job.id, job]));
  assert.deepEqual(byId.faq.readiness.missing, []);
  assert.equal(byId.faq.needsFollowUp, false);
  assert.equal(byId.faq.fromNumber, 'Withheld');
  assert.deepEqual(byId.cb.readiness.missing, ['caller_name', 'callback_number']);
  assert.equal(byId.cb.needsFollowUp, true);
  assert.deepEqual(byId.move.readiness.missing, ['postcode']);
  assert.equal(byId.legacy.outcome, '');
  assert.equal(byId.legacy.needsFollowUp, true);
  const {metrics} = store.jobs();
  assert.equal(metrics.open, 3);
  assert.equal(metrics.resolved, 1);
  // A browser test stays labelled as such and out of the inbox.
  add('web', 'r', {}, {call_type:'web_call'});
  assert.equal(store.calls().find(call => call.id === 'web').fromNumber, 'Browser test');
  assert.equal(store.jobs().jobs.some(job => job.id === 'web'), false);
});
