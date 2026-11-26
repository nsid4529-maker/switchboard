import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../server.mjs';
import { Store } from '../src/store.mjs';
import { RetellProvider } from '../src/retell.mjs';
import { buildTools, buildPrompt } from '../src/conversation.mjs';
import { handoffRecipient, handoffText, OwnerAlertService } from '../src/sms.mjs';
import { defaultProfile, validateProfile } from '../src/validation.mjs';

const owner = '+447700900555', mobileDesk = '+447700900777', landline = '+442079460002', caller = '+447700900123';
const profile = (extra = {}) => ({ ...defaultProfile(), id: 'p', name: 'Acme line', revision: 1, escalationPhone: landline, ...extra });

test('transfer defaults to a warm handoff that privately briefs the person answering', () => {
  const transfer = buildTools(profile(), 'https://x.example/api/webhooks/retell').find(tool => tool.name === 'transfer_to_team');
  assert.equal(transfer.transfer_option.type, 'warm_transfer');
  assert.equal(transfer.transfer_option.private_handoff_option.type, 'prompt');
  assert.match(transfer.transfer_option.private_handoff_option.prompt, /caller cannot hear you/i);
  assert.match(transfer.transfer_option.private_handoff_option.prompt, /do not add facts/i);
  assert.equal(transfer.transfer_option.public_handoff_option, undefined);
  assert.ok(transfer.transfer_option.agent_detection_timeout_ms >= 10000);
  const cold = buildTools(profile({ warmTransfer: false }), null).find(tool => tool.name === 'transfer_to_team');
  assert.equal(cold.transfer_option.type, 'cold_transfer');
  assert.equal(validateProfile(defaultProfile()).warmTransfer, true);
  assert.throws(() => validateProfile({ ...defaultProfile(), warmTransfer: 'yes' }), /warmTransfer/);
});

test('handoff note tool exists only when enabled with a public URL, and the prompt orders note then transfer', () => {
  const url = 'https://x.example/api/webhooks/retell';
  assert.equal(buildTools(profile(), url).some(tool => tool.name === 'send_handoff_note'), false);
  assert.equal(buildTools(profile(), null, { handoffNotes: true }).some(tool => tool.name === 'send_handoff_note'), false);
  assert.equal(buildTools(profile({ escalationPhone: '' }), url, { handoffNotes: true }).some(tool => tool.name === 'send_handoff_note'), false);
  const note = buildTools(profile(), url, { handoffNotes: true }).find(tool => tool.name === 'send_handoff_note');
  assert.equal(note.url, 'https://x.example/api/tools/handoff/note');
  assert.deepEqual(note.parameters.required, ['request']);
  assert.match(buildPrompt(profile(), { handoffNotes: true }), /call send_handoff_note once.*immediately use transfer_to_team/s);
  assert.doesNotMatch(buildPrompt(profile()), /send_handoff_note/);
});

test('note recipient prefers the owner alert mobile, else a mobile transfer number, never a landline', () => {
  assert.equal(handoffRecipient(profile({ ownerAlertNumber: owner })), owner);
  assert.equal(handoffRecipient(profile({ escalationPhone: mobileDesk })), mobileDesk);
  assert.equal(handoffRecipient(profile()), '');
  assert.equal(handoffRecipient(profile({ escalationPhone: '', ownerAlertNumber: owner })), '');
  const text = handoffText(profile(), { callerName: 'Sam', request: 'Burst pipe, wants someone now', stepsTaken: 'Gave opening hours', fromNumber: caller });
  assert.match(text, /caller requested a transfer to the team/);
  assert.match(text, /Connection is not yet confirmed/);
  assert.match(text, /Reply STOP to unsubscribe\.$/);
  assert.doesNotMatch(text, /transferring a caller to you now/);
  assert.match(text, /Sam · \+447700900123/);
  assert.match(text, /Already covered: Gave opening hours/);
  assert.match(handoffText(profile(), { request: 'x', fromNumber: '' }), /Name not given · Number withheld/);
});

async function app(t, { sender, lineExtra = {} } = {}) {
  const store = new Store(':memory:');
  const sent = [];
  const smsSender = sender ?? { configured: true, fromNumber: '+447700900001', send: async (to, body) => { sent.push({ to, body }); return { providerId: 'SM' + 'c'.repeat(32), status: 'accepted' }; }, delivery: async () => ({ providerId: 'SM' + 'c'.repeat(32), status: 'delivered' }) };
  const provider = { verifyWebhook: new RetellProvider({ apiKey: 'test-key' }).verifyWebhook.bind(new RetellProvider({ apiKey: 'test-key' })) };
  const instance = createApp({ store, provider, smsSender, env: { HOST: '127.0.0.1', RETELL_API_KEY: 'test-key' } });
  instance.server.listen(0, '127.0.0.1');
  await once(instance.server, 'listening');
  const url = `http://127.0.0.1:${instance.server.address().port}`;
  t.after(async () => { await instance.sms.stop(); await instance.handoffNotes.stop(); instance.server.closeAllConnections(); await new Promise(r => instance.server.close(r)); store.close(); });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, escalationPhone: landline, ownerAlertNumber: owner, ...lineExtra });
  store.setPrepared(line.id, { agentId: 'handoff-agent', revision: line.revision });
  const post = async (path, payload, valid = true) => {
    const raw = JSON.stringify(payload), stamp = Date.now();
    const digest = createHmac('sha256', 'test-key').update(raw + stamp).digest('hex');
    const res = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-retell-signature': valid ? `v=${stamp},d=${digest}` : 'bad' }, body: raw });
    return { status: res.status, body: await res.json() };
  };
  const toolCall = (args = { callerName: 'Sam', request: 'Urgent leak' }, call = {}) => ({ name: 'send_handoff_note', args, call: { call_id: 'live-1', agent_id: 'handoff-agent', call_type: 'phone_call', call_status: 'ongoing', from_number: caller, ...call } });
  return { store, sent, post, toolCall, ...instance };
}

test('signed in-call note texts the owner once, even before the call_started webhook arrives', async t => {
  const f = await app(t);
  const first = await f.post('/api/tools/handoff/note', f.toolCall());
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'queued');
  await f.handoffNotes.run();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].to, owner);
  assert.match(f.sent[0].body, /Sam · \+447700900123/);
  assert.match(f.sent[0].body, /Request: Urgent leak/);
  assert.equal((await f.post('/api/tools/handoff/note', f.toolCall({ request: 'Different' }))).body.status, 'queued');
  await f.handoffNotes.run();
  assert.equal(f.sent.length, 1);
});

test('handoff note rejects unsigned, browser, ended, unknown-agent and malformed calls', async t => {
  const f = await app(t);
  assert.equal((await f.post('/api/tools/handoff/note', f.toolCall(), false)).status, 401);
  for (const call of [{ call_type: 'web_call' }, { call_status: 'ended' }, { call_id: 5 }]) assert.equal((await f.post('/api/tools/handoff/note', f.toolCall(undefined, call))).status, 400);
  assert.equal((await f.post('/api/tools/handoff/note', f.toolCall({ request: 'x'.repeat(501) }))).status, 400);
  assert.equal((await f.post('/api/tools/handoff/note', { ...f.toolCall(), name: 'book_appointment' })).status, 400);
  assert.equal((await f.post('/api/tools/handoff/note', f.toolCall(undefined, { agent_id: 'unknown' }))).status, 403);
  await f.handoffNotes.run();
  assert.equal(f.sent.length, 0);
});

test('without a sender the tool tells the agent to transfer anyway', async t => {
  const f = await app(t, { sender: { configured: false } });
  const result = await f.post('/api/tools/handoff/note', f.toolCall());
  assert.equal(result.body.status, 'not_sent');
  assert.match(result.body.message, /Transfer now anyway/);
});

test('a successfully transferred call does not also trigger an after-call owner alert', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, ownerAlertNumber: owner });
  store.setPrepared(line.id, { agentId: 'a', revision: line.revision });
  const now = Date.now();
  const alerts = new OwnerAlertService({ db: store.db, sender: { configured: true }, now: () => now });
  const record = id => store.recordCall({ event: 'call_analyzed', call: { call_id: id, agent_id: 'a', call_type: 'phone_call', direction: 'inbound', from_number: caller, end_timestamp: now, disconnection_reason: id === 'moved' ? 'call_transfer' : 'user_hangup', call_analysis: { custom_analysis_data: { request: 'Wants a person', call_outcome: 'needs_callback' } } } });
  assert.equal(alerts.enqueue(record('moved'), store.profileSnapshot('a')).status, 'skipped');
  assert.equal(alerts.enqueue(record('failed'), store.profileSnapshot('a')).status, 'pending');
});
