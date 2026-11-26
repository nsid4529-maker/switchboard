import { totp } from '../src/mfa.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createApp } from '../server.mjs';
import { Store } from '../src/store.mjs';
import { RetellProvider } from '../src/retell.mjs';

async function fixture(t, options = {}) {
  const store = new Store(':memory:');
  let counter = 0;
  const provider = {
    prepare: async line => ({ agentId: `agent_${++counter}`, llmId: `llm_${counter}`, revision: line.revision, version: 0 }),
    activate: async () => {},
    createWebCall: async () => ({ accessToken: 'scoped-call-token', callId: 'web_1' }),
    listVoices: async () => [], listNumbers: async () => [],
    verifyWebhook: new RetellProvider({ apiKey: 'test-key' }).verifyWebhook.bind(new RetellProvider({ apiKey: 'test-key' })),
    ...options.provider,
  };
  const app = createApp({ store, provider, calendar: options.calendar, googleConnection: options.googleConnection, smsSender: options.smsSender, env: { HOST: '127.0.0.1', ...options.env } });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.sms.stop(); app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); store.close(); });
  async function request(path, method = 'GET', input, headers = {}) {
    const res = await fetch(url + path, { method, headers: { ...(input === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: input === undefined ? undefined : JSON.stringify(input) });
    return { status: res.status, body: await res.json(), headers: res.headers };
  }
  return { ...app, provider, request, url };
}

test('no-key app edits isolated per-line settings but never pretends a live call exists', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('/api/status')).body.configured, false);
  const { lines } = (await request('/api/lines')).body;
  assert.equal(lines.length, 2);
  const updated = await request(`/api/lines/${lines[0].id}`, 'PUT', { ...lines[0], tone: 'concise', workflow: 'callback' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.line.revision, 2);
  const reloaded = (await request('/api/lines')).body.lines;
  assert.equal(reloaded[1].revision, 1);
  assert.equal(reloaded[1].tone, 'professional');
  const prompt = (await request(`/api/lines/${lines[0].id}/prompt`)).body;
  assert.match(prompt.greeting, /AI/);
  assert.match(prompt.prompt, /callback/);
  assert.equal((await request(`/api/lines/${lines[0].id}/web-call`, 'POST', { revision: 2 })).status, 503);
  assert.deepEqual((await request('/api/calls')).body.calls, []);
});

test('stale edits, invalid numbers, empty services and unknown timezones cannot overwrite settings', async t => {
  const { request } = await fixture(t);
  const line = (await request('/api/lines')).body.lines[0];
  for (const bad of [{ phoneNumber: '020123' }, { services: '' }, { timezone: 'Moon/Base' }, { tone: 'hostile' }, { responseSpeed: '1' }, { knowledgeText: 'x'.repeat(16001) },
    { knowledgeUrls: 'https://127.0.0.1/secrets' }, { knowledgeUrls: 'http://example.com' }, { knowledgeUrls: 'https://a.local/file' }, { knowledgeUrls: 'https://name:password@example.com' },
    { knowledgeUrls: Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`).join('\n') }]) {
    assert.equal((await request(`/api/lines/${line.id}`, 'PUT', { ...line, ...bad })).status, 400);
  }
  assert.equal((await request(`/api/lines/${line.id}`, 'PUT', { ...line, name: 'Updated' })).status, 200);
  assert.equal((await request(`/api/lines/${line.id}`, 'PUT', { ...line, name: 'Stale' })).status, 409);
  assert.equal((await request('/api/lines')).body.lines[0].name, 'Updated');
});

test('knowledge is scoped to its line and duplicate website sources are normalised', async t => {
  const { request, store } = await fixture(t);
  const [a, b] = store.lines();
  const result = await request(`/api/lines/${a.id}`, 'PUT', { ...a, knowledgeText: 'Only this business offers weekend surveys.', knowledgeUrls: 'https://example.com/faq\nhttps://example.com/faq' });
  assert.equal(result.status, 200);
  assert.equal(result.body.line.knowledgeUrls, 'https://example.com/faq');
  assert.equal(store.line(b.id).knowledgeText, '');
});

test('external origins, hostile hosts and non-JSON writes are rejected', async t => {
  const { request, url } = await fixture(t);
  assert.equal((await request('/api/lines', 'GET', undefined, { Origin: 'https://hostile.example' })).status, 403);
  const hostile = await new Promise((resolve, reject) => {
    http.get(url + '/api/lines', { headers: { Host: 'hostile.example' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(hostile, 403);
  const res = await fetch(url + '/api/lines', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(res.status, 415);
  assert.equal((await request('/.env')).status, 404);
  assert.equal((await request('/data/switchboard.sqlite')).status, 404);
});

test('password protects saved data and logout invalidates the server session', async t => {
  const { request } = await fixture(t, { env: { ADMIN_PASSWORD: 'unique-long-test-password' } });
  assert.equal((await request('/api/lines')).status, 401);
  assert.equal((await request('/api/login', 'POST', { password: 'wrong' })).status, 401);
  const login = await request('/api/login', 'POST', { password: 'unique-long-test-password' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/lines', 'GET', undefined, { Cookie: cookie })).status, 200);
  assert.equal((await request('/api/logout', 'POST', {}, { Cookie: cookie })).status, 200);
  assert.equal((await request('/api/lines', 'GET', undefined, { Cookie: cookie })).status, 401);
});

test('hosting health probes work without granting access to protected data', async t => {
  const { url, request } = await fixture(t, { env: { ADMIN_PASSWORD: 'unique-long-test-password' } });
  const probe = await new Promise((resolve, reject) => {
    http.get(url + '/health', { headers: { Host: 'healthcheck.railway.app' } }, res => {
      let body = ''; res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
  assert.equal(probe.status, 200);
  assert.deepEqual(probe.body, { ok: true });
  assert.equal((await request('/api/lines')).status, 401);
});

test('cannot expose pilot publicly without HTTPS origin and strong admin password', () => {
  assert.throws(() => createApp({ env: { HOST: '0.0.0.0' } }), /External hosting requires/);
  assert.throws(() => createApp({ env: { PUBLIC_BASE_URL: 'http://example.com' } }), /HTTPS/);
  assert.throws(() => createApp({ env: { PUBLIC_BASE_URL: 'https://example.com', ADMIN_PASSWORD: 'short' } }), /16 characters/);
});

test('preparing and editing drafts never changes live revision; activation failure cannot claim success', async t => {
  const { request, store } = await fixture(t, { env: { RETELL_API_KEY: 'test-key' }, provider: { activate: async () => { throw Object.assign(new Error('Rejected'), { status: 502 }); } } });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, phoneNumber: '+442012345678' });
  const prepared = await request(`/api/lines/${line.id}/prepare`, 'POST', { revision: line.revision });
  assert.equal(prepared.status, 200);
  assert.equal(prepared.body.line.live, null);
  const live = store.setLive(line.id);
  const edited = await request(`/api/lines/${line.id}`, 'PUT', { ...live, instructions: 'Ask about parking.' });
  assert.equal(edited.body.line.live.revision, 2);
  assert.equal(edited.body.line.revision, 3);
  assert.equal((await request(`/api/lines/${line.id}/activate`, 'POST', { revision: 3 })).status, 400); // Public webhook required.
  assert.equal(store.line(line.id).live.revision, 2);
  assert.equal((await request(`/api/lines/${line.id}`, 'PUT', { ...edited.body.line, phoneNumber: '+442012345679' })).status, 409);
});

test('line stays locked during provider preparation and old revisions cannot be activated', async t => {
  let release;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const { request, store } = await fixture(t, { env: { RETELL_API_KEY: 'test-key' }, provider: { prepare: async line => {
    started(); await gate; return { agentId: 'slow-agent', llmId: 'llm', revision: line.revision, version: 0 };
  } } });
  const line = store.lines()[0];
  const pending = request(`/api/lines/${line.id}/prepare`, 'POST', { revision: 1 });
  await ready;
  const result = await request(`/api/lines/${line.id}`, 'PUT', { ...line, name: 'Racing update' });
  release();
  assert.equal(result.status, 409);
  assert.equal((await pending).status, 200);
  assert.equal((await request(`/api/lines/${line.id}/web-call`, 'POST', { revision: 999 })).status, 409);
});

test('browser test uses an isolated engine with no telephone transfer tool', async t => {
  const preparedProfiles = [];
  let testCall;
  const { request, store } = await fixture(t, { env: { RETELL_API_KEY: 'test-key' }, provider: {
    prepare: async profile => { preparedProfiles.push(profile); return { agentId: 'browser-only', llmId: 'llm', revision: profile.revision, version: 0 }; },
    createWebCall: async prepared => { testCall = prepared; return { accessToken: 'test-only', callId: 'browser' }; },
  } });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, escalationPhone: '+442012345679' });
  const response = await request(`/api/lines/${line.id}/web-call`, 'POST', { revision: line.revision });
  assert.equal(response.status, 200);
  assert.equal(preparedProfiles[0].escalationPhone, '');
  assert.equal(store.line(line.id).escalationPhone, '+442012345679');
  assert.equal(store.line(line.id).prepared, null);
  assert.equal(store.line(line.id).live, null);
  assert.equal(testCall.agentId, store.line(line.id).testPrepared.agentId);
});

test('hosting change rebuilds the agent with the public webhook before activation; errors do not advance live state', async t => {
  let failActivation = false;
  let builds = 0;
  const { request, store } = await fixture(t, {
    env: { RETELL_API_KEY: 'test-key', PUBLIC_BASE_URL: 'https://switchboard.example.com', ADMIN_PASSWORD: 'secure-test-password-123' },
    provider: {
      prepare: async (line, { webhookUrl }) => ({ agentId: `hosted-${++builds}`, llmId: 'llm', revision: line.revision, version: 0, webhookUrl }),
      activate: async () => { if (failActivation) throw Object.assign(new Error('Provider failure'), { status: 502 }); },
    },
  });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, phoneNumber: '+442012345678' });
  store.setPrepared(line.id, { agentId: 'old-local-agent', llmId: 'old-llm', revision: line.revision, version: 0, webhookUrl: null });
  const login = await request('/api/login', 'POST', { password: 'secure-test-password-123' });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const first = await request(`/api/lines/${line.id}/activate`, 'POST', { revision: line.revision }, headers);
  assert.equal(first.status, 200);
  assert.equal(first.body.line.live.agentId, 'hosted-1');
  assert.equal(first.body.line.prepared.webhookUrl, 'https://switchboard.example.com/api/webhooks/retell');
  const edited = store.update(line.id, { ...first.body.line, tone: 'concise' });
  failActivation = true;
  const failed = await request(`/api/lines/${line.id}/activate`, 'POST', { revision: edited.revision }, headers);
  assert.equal(failed.status, 502);
  assert.equal(store.line(line.id).live.agentId, 'hosted-1');
  assert.equal(store.line(line.id).live.revision, line.revision);
});

test('authenticated rollback restores the exact previous agent, preserves draft and rejects retries or failed routing', async t => {
  let generation=0, failRestore=false;
  const activations=[];
  const {request,store} = await fixture(t,{
    env:{RETELL_API_KEY:'test-key',PUBLIC_BASE_URL:'https://switchboard.example.com',ADMIN_PASSWORD:'secure-test-password-123'},
    provider:{
      prepare:async(line,{webhookUrl})=>({agentId:`rollback-${++generation}`,version:generation,revision:line.revision,webhookUrl}),
      activate:async(prepared,options)=>{activations.push({prepared,options});if(options.restorePublished&&failRestore)throw Object.assign(new Error('Provider rejected restore'),{status:502});},
    },
  });
  let line=store.lines()[0];
  line=store.update(line.id,{revision:line.revision,phoneNumber:'+442079460001'});
  const login=await request('/api/login','POST',{password:'secure-test-password-123'});
  const headers={Cookie:login.headers.get('set-cookie').split(';')[0]};
  line=(await request(`/api/lines/${line.id}/activate`,'POST',{revision:line.revision},headers)).body.line;
  line=store.update(line.id,{revision:line.revision,tone:'concise'});
  line=(await request(`/api/lines/${line.id}/activate`,'POST',{revision:line.revision},headers)).body.line;
  line=store.update(line.id,{revision:line.revision,instructions:'Unpublished draft stays saved.'});
  const input={revision:line.revision,liveAgentId:line.live.agentId,previousAgentId:line.previousLive.agentId};
  const path=`/api/lines/${line.id}/rollback`;
  assert.equal((await request(path,'POST',input)).status,401);
  assert.equal((await request(path,'POST',{...input,revision:line.revision-1},headers)).status,409);
  failRestore=true;
  assert.equal((await request(path,'POST',input,headers)).status,502);
  assert.equal(store.line(line.id).live.agentId,'rollback-2');
  assert.equal(store.line(line.id).previousLive.agentId,'rollback-1');
  failRestore=false;
  const restored=await request(path,'POST',input,headers);
  assert.equal(restored.status,200);
  assert.equal(restored.body.line.live.agentId,'rollback-1');
  assert.equal(restored.body.line.live.version,1);
  assert.equal(restored.body.line.previousLive.agentId,'rollback-2');
  assert.equal(restored.body.line.instructions,line.instructions);
  assert.equal(restored.body.line.revision,line.revision);
  assert.deepEqual(restored.body.line.prepared,line.prepared);
  assert.equal(activations.at(-1).options.restorePublished,true);
  assert.equal(activations.at(-1).options.phoneNumber,'+442079460001');
  assert.equal(activations.at(-1).options.previousAgentId,'rollback-2');
  assert.equal((await request(path,'POST',input,headers)).status,409);
  assert.equal(generation,2);
});

test('rollback refuses changed webhook or automatic SMS policy before contacting the provider', async t => {
  let activationCount=0;
  const {request,store}=await fixture(t,{
    env:{RETELL_API_KEY:'test-key',PUBLIC_BASE_URL:'https://switchboard.example.com',ADMIN_PASSWORD:'secure-test-password-123',SMS_AUTOMATIC_TEST_NUMBER:'+447700900123'},
    smsSender:smsSenderFixture(),provider:{activate:async()=>{activationCount++;}},
  });
  let line=store.lines()[0];line=store.update(line.id,{revision:line.revision,phoneNumber:'+442079460001',smsEnabled:true});
  store.setPrepared(line.id,{agentId:'previous-rollback',version:0,revision:line.revision,webhookUrl:'https://old.example/api/webhooks/retell'});store.setLive(line.id);
  line=store.update(line.id,{revision:line.revision,tone:'concise'});
  store.setPrepared(line.id,{agentId:'current-rollback',version:0,revision:line.revision,webhookUrl:'https://switchboard.example.com/api/webhooks/retell'});line=store.setLive(line.id);
  const login=await request('/api/login','POST',{password:'secure-test-password-123'});
  const headers={Cookie:login.headers.get('set-cookie').split(';')[0]};
  const input={revision:line.revision,liveAgentId:line.live.agentId,previousAgentId:line.previousLive.agentId};
  const path=`/api/lines/${line.id}/rollback`;
  assert.equal((await request(path,'POST',input,headers)).status,409);
  store.write({...line,previousLive:{...line.previousLive,webhookUrl:'https://switchboard.example.com/api/webhooks/retell'}});
  const smsMismatch=await request(path,'POST',input,headers);
  assert.equal(smsMismatch.status,409);assert.match(smsMismatch.body.error,/Automatic test SMS settings changed/);
  assert.equal(activationCount,0);
});

test('rollback holds the per-line lock until routing has been confirmed', async t => {
  let release, started;
  const gate=new Promise(resolve=>{release=resolve;});
  const ready=new Promise(resolve=>{started=resolve;});
  const {request,store}=await fixture(t,{
    env:{RETELL_API_KEY:'test-key',PUBLIC_BASE_URL:'https://switchboard.example.com',ADMIN_PASSWORD:'secure-test-password-123'},
    provider:{activate:async()=>{started();await gate;}},
  });
  let line=store.lines()[0];line=store.update(line.id,{revision:line.revision,phoneNumber:'+442079460001'});
  const webhookUrl='https://switchboard.example.com/api/webhooks/retell';
  store.setPrepared(line.id,{agentId:'lock-before',version:0,revision:line.revision,webhookUrl});store.setLive(line.id);
  line=store.update(line.id,{revision:line.revision,tone:'concise'});
  store.setPrepared(line.id,{agentId:'lock-after',version:0,revision:line.revision,webhookUrl});line=store.setLive(line.id);
  const login=await request('/api/login','POST',{password:'secure-test-password-123'});
  const headers={Cookie:login.headers.get('set-cookie').split(';')[0]};
  const input={revision:line.revision,liveAgentId:line.live.agentId,previousAgentId:line.previousLive.agentId};
  const pending=request(`/api/lines/${line.id}/rollback`,'POST',input,headers);
  await ready;
  try {
    assert.equal((await request(`/api/lines/${line.id}`,'PUT',{revision:line.revision,name:'Racing edit'},headers)).status,409);
    assert.equal((await request(`/api/lines/${line.id}/rollback`,'POST',input,headers)).status,409);
    assert.equal(store.line(line.id).live.agentId,'lock-after');
  } finally {release();}
  assert.equal((await pending).status,200);
  assert.equal(store.line(line.id).live.agentId,'lock-before');
});

test('webhooks verify exact body, bind by stored agent ID, and reject replay degradation', async t => {
  const { store, request, url } = await fixture(t, { env: { RETELL_API_KEY: 'test-key' } });
  const [one, two] = store.lines();
  store.setPrepared(one.id, { agentId: 'known', llmId: 'llm', revision: 1, version: 0 });
  store.setPrepared(two.id, { agentId: 'known-other-line', llmId: 'llm-other', revision: 1, version: 0 });
  async function post(event, valid = true) {
    const raw = JSON.stringify(event);
    const stamp = Date.now();
    const digest = createHmac('sha256', 'test-key').update(raw + stamp).digest('hex');
    return fetch(url + '/api/webhooks/retell', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-retell-signature': valid ? `v=${stamp},d=${digest}` : 'bad' }, body: raw });
  }
  const event = { event: 'call_analyzed', call: { call_id: 'real-call', agent_id: 'known', metadata: { line_id: two.id }, transcript: 'A corrected request.', call_analysis: { call_summary: 'Needs a survey.' } } };
  assert.equal((await post(event, false)).status, 401);
  assert.equal((await post(event)).status, 200);
  assert.equal((await post(event)).status, 200);
  await post({ event: 'call_started', call: { ...event.call, transcript: '' } });
  await post({ event: 'call_analyzed', call: { ...event.call, call_id: 'spoof', agent_id: 'unknown' } });
  await post({ event: 'call_analyzed', call: { ...event.call, agent_id: 'known-other-line', call_analysis: { call_summary: 'Wrong line' } } });
  const calls = (await request('/api/calls')).body.calls;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].lineId, one.id);
  assert.equal(calls[0].summary, 'Needs a survey.');
  assert.equal(calls[0].transcript, 'A corrected request.');
  assert.equal(calls[0].status, 'analysed');
});

test('SQLite settings survive reopening and cannot reserve the same number twice', () => {
  const directory = mkdtempSync(join(tmpdir(), 'switchboard-test-'));
  const file = join(directory, 'pilot.sqlite');
  try {
    const first = new Store(file);
    const [a, b] = first.lines();
    first.update(a.id, { ...a, phoneNumber: '+442012345678', businessName: 'Persisted business' });
    assert.throws(() => first.update(b.id, { ...b, phoneNumber: '+442012345678' }), /another profile/);
    first.close();
    const second = new Store(file);
    assert.equal(second.line(a.id).businessName, 'Persisted business');
    assert.equal(second.lines().length, 2);
    second.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

function addJobCall(store, line, id, options = {}) {
  const agentId = `jobs-${line.id}`;
  if (!store.line(line.id).prepared) store.setPrepared(line.id, { agentId, llmId: 'jobs-llm', revision: line.revision, version: 0 });
  const event = { event: 'call_analyzed', call: {
    call_id: id, agent_id: agentId, call_type: 'phone_call', from_number: '+442079460111',
    transcript: 'Please ask the team to call me about servicing.',
    call_analysis: { call_summary: 'Service enquiry, not a booking.', custom_analysis_data: { caller_name: 'Test Caller', callback_number: '+442079460111', request: 'Service enquiry' } },
    ...options,
  } };
  store.recordCall(event);
  return event;
}

test('job queue separates real analysed enquiries by line and never treats AI success as booked', async t => {
  const { store, request } = await fixture(t);
  const [a, b] = store.lines();
  addJobCall(store, a, 'phone-a');
  addJobCall(store, b, 'phone-b');
  addJobCall(store, a, 'browser-a', { call_type: 'web_call' });
  const result = await request(`/api/jobs?lineId=${a.id}`);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.jobs.map(j => j.id), ['phone-a']);
  assert.equal(result.body.jobs[0].review.status, 'new');
  // The default receptionist workflow does not collect a postcode, so it is not reported missing.
  assert.deepEqual(result.body.jobs[0].readiness.missing, []);
  assert.equal(result.body.metrics.booked, 0);
  assert.equal(result.body.metrics.total, 1);
  assert.equal('transcript' in result.body.jobs[0], false);
  const detail = await request('/api/jobs/phone-a');
  assert.equal(detail.status, 200);
  assert.match(detail.body.job.transcript, /servicing/);
  assert.equal((await request('/api/jobs/browser-a')).status, 400);
  assert.equal((await request('/api/jobs?lineId=missing')).status, 404);
});

test('job review validates outcomes, persists independently of webhooks and rejects stale edits', async t => {
  const { store, request } = await fixture(t);
  const line = store.lines()[0];
  const event = addJobCall(store, line, 'job-review');
  const initial = (await request(`/api/jobs?lineId=${line.id}`)).body.jobs[0].review;
  const review = { ...initial, owner: 'Office', status: 'contacted', dueAt: '2020-01-01T09:00:00.000Z', notes: 'Called, waiting for a reply.', valuePence: null };
  for (const bad of [{ status: 'invented' }, { valuePence: -1 }, { valuePence: 1.2 }, { valuePence: '123' }, { notes: 'x'.repeat(4001) }, { owner: [] }, { dueAt: 'tomorrow' }, { status: 'booked', owner: '' }, { status: 'booked', notes: '' }]) {
    assert.equal((await request('/api/jobs/job-review', 'PUT', { ...review, ...bad })).status, 400);
  }
  const saved = await request('/api/jobs/job-review', 'PUT', review);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.job.review.revision, 1);
  assert.equal((await request('/api/jobs/job-review', 'PUT', review)).status, 409);
  store.recordCall(event);
  store.recordCall({ ...event, event: 'call_ended' });
  let state = (await request(`/api/jobs?lineId=${line.id}`)).body;
  assert.equal(state.jobs[0].review.notes, review.notes);
  assert.equal(state.metrics.overdue, 1);
  const booked = await request('/api/jobs/job-review', 'PUT', { ...saved.body.job.review, status: 'booked', notes: 'Office confirmed appointment, job reference TEST-001.', valuePence: 12550 });
  assert.equal(booked.status, 200);
  state = (await request(`/api/jobs?lineId=${line.id}`)).body;
  assert.equal(state.metrics.booked, 1);
  assert.equal(state.metrics.bookedValuePence, 12550);
  assert.equal(state.metrics.open, 0);
  assert.equal(state.metrics.overdue, 0);
  addJobCall(store, line, 'test-call', { call_type: 'web_call' });
  assert.equal((await request('/api/jobs/test-call', 'PUT', review)).status, 400);
  assert.equal((await request('/api/jobs/nonexistent', 'PUT', review)).status, 404);
});

test('job data and mutations require the same administrator authentication as calls', async t => {
  const { request } = await fixture(t, { env: { ADMIN_PASSWORD: 'unique-long-test-password' } });
  assert.equal((await request('/api/jobs')).status, 401);
  assert.equal((await request('/api/jobs/private-call')).status, 401);
  assert.equal((await request('/api/jobs/anything', 'PUT', {})).status, 401);
});

test('human job outcomes survive reopening the database', () => {
  const directory = mkdtempSync(join(tmpdir(), 'switchboard-jobs-'));
  const file = join(directory, 'pilot.sqlite');
  let store;
  try {
    store = new Store(file);
    const line = store.lines()[0];
    addJobCall(store, line, 'persistent-job');
    store.updateJob('persistent-job', { revision: 0, status: 'lost', owner: 'Office', dueAt: '', notes: 'Caller chose another supplier.', valuePence: null });
    store.close();
    store = new Store(file);
    assert.equal(store.jobs(line.id).jobs[0].review.status, 'lost');
    assert.equal(store.jobs(line.id).jobs[0].review.notes, 'Caller chose another supplier.');
  } finally { store?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('calendar settings validate, stay disabled by default and require administrator access', async t => {
  const {request,store} = await fixture(t);
  const line=store.lines()[0];
  assert.equal(line.bookingEnabled,false);
  for(const bad of [{bookingEnabled:'true'},{bookingDuration:1},{bookingWeekdays:'0,8'},{bookingStart:'17:00',bookingEnd:'09:00'},{bookingHorizonDays:100},{bookingEnabled:true,bookingCalendarId:''}]) assert.equal((await request(`/api/lines/${line.id}`,'PUT',{...line,...bad})).status,400);
  assert.equal((await request('/api/calendar/status')).body.connected,false);
  assert.equal((await request('/api/calendar/connect','POST',{})).status,503);
  const secured=await fixture(t,{env:{ADMIN_PASSWORD:'calendar-test-long-password'}});
  for(const path of ['/api/calendar/status','/api/calendar/calendars']) assert.equal((await secured.request(path)).status,401);
  assert.equal((await secured.request('/api/calendar/connect','POST',{})).status,401);
});

test('signed calendar tools use pinned line rules, reject browser calls and expose verified booking separately', async t => {
  const events=new Map(); let writes=0;
  const calendar={listCalendars:async()=>[{id:'calendar-one',name:'Appointments',timezone:'Europe/London'}],busy:async()=>[],getEvent:async(_,id)=>events.get(id)||null,insertEvent:async(_,event)=>{writes++; const saved={...event,status:'confirmed'};events.set(event.id,saved);return saved;}};
  const {request,store,url}=await fixture(t,{env:{RETELL_API_KEY:'test-key'},calendar,googleConnection:{connected:true,configured:true}});
  let line=store.create({name:'Booking line',businessName:'Example',bookingEnabled:true,bookingCalendarId:'calendar-one',bookingWeekdays:'1,2,3,4,5,6,7',bookingLeadHours:0});
  store.setPrepared(line.id,{agentId:'booking-agent',llmId:'booking-llm',revision:1,version:0});
  store.update(line.id,{...line,bookingCalendarId:'unpublished-other-calendar'});
  const call={call_id:'booking-phone',agent_id:'booking-agent',call_type:'phone_call',call_status:'ongoing'};
  async function tool(action,args,context=call,valid=true){
    const raw=JSON.stringify({name:action==='book'?'book_appointment':'check_availability',call:context,args});
    const stamp=Date.now();const digest=createHmac('sha256','test-key').update(raw+stamp).digest('hex');
    const res=await fetch(`${url}/api/tools/calendar/${action}`,{method:'POST',headers:{'Content-Type':'application/json','x-retell-signature':valid?`v=${stamp},d=${digest}`:'bad'},body:raw});
    return {status:res.status,body:await res.json()};
  }
  const date=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
  assert.equal((await tool('availability',{date},call,false)).status,401);
  assert.equal((await tool('availability',{date},{...call,call_type:'web_call'})).status,400);
  assert.equal((await tool('availability',{date},{...call,agent_id:'unknown'})).status,403);
  assert.equal((await tool('availability',{date},{...call,call_status:'ended'})).status,400);
  const available=await tool('availability',{date});
  assert.equal(available.status,200);
  assert.ok(available.body.slots.length);
  const args={slotToken:available.body.slots[0].token,callerName:'Example Caller',callbackNumber:'+442079460000',postcode:'SW1A 1AA',confirmed:true};
  assert.equal((await tool('book',{...args,confirmed:false})).status,400);
  const booked=await tool('book',args);
  assert.equal(booked.body.status,'confirmed');
  assert.equal((await tool('book',args)).body.eventId,booked.body.eventId);
  assert.equal(writes,1);
  store.recordCall({event:'call_analyzed',call:{...call,from_number:'+442079460000'}});
  const job=(await request(`/api/jobs?lineId=${line.id}`)).body.jobs[0];
  assert.equal(job.calendarBooking.status,'confirmed');
  assert.equal(job.review.status,'new');
  assert.equal((await request('/api/calendar/calendars')).body.calendars[0].summary,'Appointments');
});

test('browser voice preparation strips calendar actions and stores a nonbooking snapshot', async t => {
  const profiles=[];
  const {request,store}=await fixture(t,{env:{RETELL_API_KEY:'test-key'},provider:{prepare:async profile=>{profiles.push(profile);return {agentId:'test-calendar-agent',llmId:'llm',revision:profile.revision,version:0};}}});
  const line=store.create({bookingEnabled:true,approvedBookingEnabled:true,bookingCalendarId:'cal'});
  const res=await request(`/api/lines/${line.id}/web-call`,'POST',{revision:1});
  assert.equal(res.status,200);
  assert.equal(profiles[0].bookingEnabled,false);
  assert.equal(profiles[0].approvedBookingEnabled,false);
  assert.equal(store.bookingProfile('test-calendar-agent').bookingEnabled,false);
  assert.equal(store.bookingProfile('test-calendar-agent').approvedBookingEnabled,false);
  assert.equal(store.line(line.id).bookingEnabled,true);
});

test('approved jobs require protected operator approval and signed per-client tool calls', async t => {
  const events=new Map();let writes=0;
  const calendar={listCalendars:async()=>[{id:'team',name:'Team'},{id:'room',name:'Room'}],busy:async()=>[],getEvent:async(cal,id)=>events.get(cal+id)||null,insertEvent:async(cal,event)=>{writes++;const result={...event,status:'confirmed'};events.set(cal+event.id,result);return result;}};
  const {store,request,url}=await fixture(t,{env:{RETELL_API_KEY:'test-key'},calendar,googleConnection:{configured:true,connected:true}});
  const line=store.create({name:'Workflow client',approvedBookingEnabled:true,bookingLeadHours:0});
  store.setPrepared(line.id,{agentId:'approved-api-agent',llmId:'llm',revision:1,version:0});
  store.recordCall({event:'call_analyzed',call:{call_id:'approval-source',agent_id:'approved-api-agent',call_type:'phone_call'}});
  const date=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
  const input={title:'Agreed service visit',customerName:'Example Customer',callbackNumber:'+442079460000',details:'Approved scope for this customer.',quotePence:25000,durationMinutes:60,bufferMinutes:15,calendarIds:['team','room'],allowedDate:date,earliestStart:'09:00',latestFinish:'17:00',approved:true};
  assert.equal((await request('/api/jobs/approval-source/approval','POST',{...input,calendarIds:['not-authorized']})).status,400);
  const approval=await request('/api/jobs/approval-source/approval','POST',input);
  assert.equal(approval.status,201);
  assert.equal(writes,0);
  assert.equal(approval.body.job.status,'approved');
  assert.equal((await request('/api/jobs/approval-source/approval','POST',input)).status,409);
  assert.equal((await request(`/api/approved-jobs?lineId=${line.id}`)).body.jobs.length,1);
  async function tool(action,args,changes={},signature=true){
    const raw=JSON.stringify({name:action==='book'?'book_approved_job':'check_approved_job_availability',call:{call_id:'approval-booking-call',agent_id:'approved-api-agent',call_type:'phone_call',call_status:'ongoing',...changes},args});
    const stamp=Date.now(),digest=createHmac('sha256','test-key').update(raw+stamp).digest('hex');
    const res=await fetch(`${url}/api/tools/approved-jobs/${action}`,{method:'POST',headers:{'Content-Type':'application/json','x-retell-signature':signature?`v=${stamp},d=${digest}`:'invalid'},body:raw});
    return {status:res.status,body:await res.json()};
  }
  const query={bookingReference:approval.body.job.bookingReference,callbackNumber:input.callbackNumber,date};
  assert.equal((await tool('availability',query,{},false)).status,401);
  assert.equal((await tool('availability',query,{call_type:'web_call'})).status,400);
  assert.equal((await tool('availability',query,{agent_id:'unknown'})).status,403);
  assert.equal((await tool('availability',{...query,callbackNumber:'+442079460999'})).status,400);
  const slots=await tool('availability',query);
  assert.equal(slots.status,200);
  const choice={slotToken:slots.body.slots[0].token,confirmed:true};
  const booked=await tool('book',choice);
  assert.equal(booked.body.status,'confirmed');
  assert.equal(writes,2);
  assert.equal((await tool('book',choice)).body.status,'confirmed');
  assert.equal(writes,2);
  const job=(await request('/api/jobs/approval-source')).body.job;
  assert.equal(job.approvedBookings[0].status,'confirmed');
  assert.equal(job.review.status,'new');
  const secure=await fixture(t,{env:{ADMIN_PASSWORD:'approved-job-test-password'}});
  assert.equal((await secure.request('/api/approved-jobs?lineId=private')).status,401);
  assert.equal((await secure.request('/api/jobs/private/approval','POST',input)).status,401);
});

function smsSenderFixture(configured = true) {
  const sent = [];
  return { sent, configured, fromNumber: '+447700900001',
    send: async (to, body) => { sent.push({ to, body }); return { providerId: 'SM' + 'a'.repeat(32), status: 'accepted' }; },
    delivery: async () => ({ providerId: 'SM' + 'a'.repeat(32), status: 'delivered' }),
  };
}
function smsEvent(agentId, callId = 'sms-phone-call', extra = {}) {
  return { event: 'call_analyzed', call: { call_id: callId, agent_id: agentId, call_type: 'phone_call', direction: 'inbound', from_number: '+447700900123', start_timestamp: Date.now() - 120000, end_timestamp: Date.now() - 1000,
    transcript: 'Caller: Yes, please text me a summary. That incoming mobile number is correct.',
    call_analysis: { call_summary: 'A servicing question.', custom_analysis_data: { sms_consent: true, sms_number: '+447700900123', sms_topic: 'Routine servicing', sms_follow_up: false } }, ...extra } };
}
async function postSignedWebhook(url, event, valid = true) {
  const raw = JSON.stringify(event);
  const stamp = Date.now();
  const digest = createHmac('sha256', 'test-key').update(raw + stamp).digest('hex');
  return fetch(url + '/api/webhooks/retell', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-retell-signature': valid ? `v=${stamp},d=${digest}` : 'bad' }, body: raw });
}

test('signed analysed calls queue one SMS and preserve provider acceptance separately from delivery', async t => {
  const sender = smsSenderFixture();
  const { store, request, url, sms } = await fixture(t, { env: { RETELL_API_KEY: 'test-key' }, smsSender: sender });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, smsEnabled: true, businessName: 'Example Service' });
  store.setPrepared(line.id, { agentId: 'sms-enabled', llmId: 'llm-sms', revision: line.revision, version: 0 });
  const event = smsEvent('sms-enabled');
  assert.equal((await postSignedWebhook(url, event)).status, 200);
  assert.equal(sms.get(event.call.call_id).status, 'pending');
  await sms.run();
  assert.equal(sender.sent.length, 1);
  assert.equal(sender.sent[0].to, '+447700900123');
  assert.match(sender.sent[0].body, /^Example Service:/);
  assert.equal(sms.get(event.call.call_id).status, 'accepted');
  assert.equal((await postSignedWebhook(url, event)).status, 200);
  await sms.run();
  assert.equal(sender.sent.length, 1);
  const first = (await request('/api/calls')).body.calls[0];
  assert.equal(first.sms.status, 'accepted');
  assert.match(first.sms.reason, /not yet confirmed/);
  store.db.prepare('UPDATE sms_outbox SET next_check=0 WHERE call_id=?').run(event.call.call_id);
  await sms.run();
  assert.equal((await request('/api/calls')).body.calls[0].sms.status, 'delivered');
  assert.equal(sender.sent.length, 1);
});

test('unsigned and unknown-agent events cannot trigger SMS; prepared revision preserves sender business and consent policy', async t => {
  const sender = smsSenderFixture();
  const { store, url, sms } = await fixture(t, { env: { RETELL_API_KEY: 'test-key' }, smsSender: sender });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, smsEnabled: true, businessName: 'Original Business' });
  store.setPrepared(line.id, { agentId: 'pinned-sms', llmId: 'llm', revision: line.revision, version: 0 });
  store.update(line.id, { ...store.line(line.id), smsEnabled: false, businessName: 'New Draft Business' });
  assert.equal((await postSignedWebhook(url, smsEvent('pinned-sms', 'unsigned'), false)).status, 401);
  assert.equal((await postSignedWebhook(url, smsEvent('unknown', 'unknown-agent'))).status, 200);
  await sms.run();
  assert.equal(sender.sent.length, 0);
  assert.equal(sms.get('unsigned'), null);
  assert.equal(sms.get('unknown-agent'), null);
  assert.equal((await postSignedWebhook(url, smsEvent('pinned-sms', 'old-live-revision'))).status, 200);
  await sms.run();
  assert.equal(sender.sent.length, 1);
  assert.match(sender.sent[0].body, /^Original Business:/);
  assert.doesNotMatch(sender.sent[0].body, /New Draft Business/);
});

test('legacy prepared agents without SMS snapshot still accept call events without texting', async t => {
  const sender = smsSenderFixture();
  const { store, url, sms, request } = await fixture(t, { env: { RETELL_API_KEY: 'test-key' }, smsSender: sender });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, smsEnabled: true });
  // Before deployment snapshots existed, only this association was stored.
  store.db.prepare('INSERT INTO deployments(agent_id,line_id,revision) VALUES(?,?,?)').run('legacy-agent', line.id, 1);
  assert.equal((await postSignedWebhook(url, smsEvent('legacy-agent', 'legacy-call'))).status, 200);
  await sms.run();
  assert.equal(sender.sent.length, 0);
  assert.equal(sms.get('legacy-call'), null);
  assert.equal((await request('/api/calls')).body.calls[0].status, 'analysed');
});

test('browser tests strip SMS capabilities without requiring SMS credentials', async t => {
  const prepared = [];
  const sender = smsSenderFixture(false);
  const { store, request, url, sms } = await fixture(t, { env: { RETELL_API_KEY: 'test-key' }, smsSender: sender, provider: { prepare: async profile => { prepared.push(profile); return { agentId: 'sms-browser-only', llmId: 'llm', revision: profile.revision, version: 0 }; } } });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, smsEnabled: true });
  const result = await request(`/api/lines/${line.id}/web-call`, 'POST', { revision: line.revision });
  assert.equal(result.status, 200);
  assert.equal(prepared[0].smsEnabled, false);
  assert.equal(prepared[0].bookingEnabled, false);
  assert.equal(prepared[0].approvedBookingEnabled, false);
  assert.equal(prepared[0].escalationPhone, '');
  assert.equal(store.bookingProfile('sms-browser-only').smsEnabled, false);
  assert.equal(store.line(line.id).smsEnabled, true);
  assert.equal((await postSignedWebhook(url, smsEvent('sms-browser-only', 'sms-browser', { call_type: 'web_call' }))).status, 200);
  await sms.run();
  assert.equal(sender.sent.length, 0);
  assert.equal(sms.get('sms-browser'), null);
});

test('SMS configuration and delivery metadata require administrator authentication and mask the test recipient', async t => {
  const sender = smsSenderFixture();
  const { request } = await fixture(t, { env: { ADMIN_PASSWORD: 'unique-long-test-password', SMS_AUTOMATIC_TEST_NUMBER:'+447700900123' }, smsSender: sender });
  assert.equal((await request('/api/sms/status')).status, 401);
  assert.equal((await request('/api/calls')).status, 401);
  const login = await request('/api/login', 'POST', { password: 'unique-long-test-password' });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const result = await request('/api/sms/status', 'GET', undefined, headers);
  assert.equal(result.status, 200);
  assert.equal(result.body.configured, true);
  assert.equal(result.body.sender, sender.fromNumber);
  assert.equal('authToken' in result.body, false);
  assert.equal('accountSid' in result.body, false);
  assert.equal(result.body.automaticTestLast4,'0123');
  assert.ok(!JSON.stringify(result.body).includes('+447700900123'));
});

test('automatic summary configuration rebuilds preparation and signed calls use the real caller number', async t => {
  const sender = smsSenderFixture(), prepared = [];
  const webhookUrl = 'https://switchboard.example.com/api/webhooks/retell';
  const {store,request,url,sms} = await fixture(t, {
    env:{RETELL_API_KEY:'test-key',PUBLIC_BASE_URL:'https://switchboard.example.com',ADMIN_PASSWORD:'secure-test-password-123',SMS_AUTOMATIC_TEST_NUMBER:'+447700900123'},
    smsSender:sender,
    provider:{prepare:async (line,options)=>{prepared.push(options); return {agentId:`auto-${prepared.length}`,llmId:'llm',revision:line.revision,version:0,webhookUrl:options.webhookUrl};}},
  });
  let line=store.lines()[0]; line=store.update(line.id,{revision:line.revision,smsEnabled:true,phoneNumber:'+447700900001'});
  store.setPrepared(line.id,{agentId:'old-manual-agent',revision:line.revision,version:0,webhookUrl});
  const login=await request('/api/login','POST',{password:'secure-test-password-123'});
  const headers={Cookie:login.headers.get('set-cookie').split(';')[0]};
  const first=await request(`/api/lines/${line.id}/activate`,'POST',{revision:line.revision},headers);
  assert.equal(first.status,200); assert.equal(prepared.length,1);
  assert.equal(prepared[0].automaticTestNumber,'+447700900123');
  assert.ok(!JSON.stringify(first.body.line).includes('+447700900123'));
  assert.equal((await request(`/api/lines/${line.id}/activate`,'POST',{revision:line.revision},headers)).status,200);
  assert.equal(prepared.length,1);
  const event=smsEvent('auto-1','automatic-test',{call_analysis:{custom_analysis_data:{sms_topic:'opening hours'}}});
  assert.equal((await postSignedWebhook(url,event)).status,200);
  await sms.run(); assert.equal(sender.sent.length,1); assert.equal(sender.sent[0].to,'+447700900123');
  assert.equal((await postSignedWebhook(url,event)).status,200);
  await sms.run(); assert.equal(sender.sent.length,1);
});

test('signed analysed call alerts the owner from the prepared snapshot; draft edits and resolved calls do not', async t => {
  const sender = smsSenderFixture();
  const { store, request, url, ownerAlerts } = await fixture(t, { env: { RETELL_API_KEY: 'test-key' }, smsSender: sender });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, ownerAlertNumber: '+447700900555' });
  store.setPrepared(line.id, { agentId: 'alerting', llmId: 'llm', revision: line.revision, version: 0 });
  store.update(line.id, { ...store.line(line.id), ownerAlertNumber: '+447700900666' });
  const actionable = smsEvent('alerting', 'needs-owner');
  actionable.call.call_analysis.custom_analysis_data = { caller_name: 'Sam', request: 'Quote please', call_outcome: 'needs_callback' };
  assert.equal((await postSignedWebhook(url, actionable)).status, 200);
  const resolved = smsEvent('alerting', 'faq-only');
  resolved.call.call_analysis.custom_analysis_data = { request: 'Opening hours', call_outcome: 'resolved' };
  assert.equal((await postSignedWebhook(url, resolved)).status, 200);
  await ownerAlerts.run();
  assert.equal(sender.sent.length, 1);
  assert.equal(sender.sent[0].to, '+447700900555');
  assert.match(sender.sent[0].body, /Sam · Call \+447700900123/);
  const calls = (await request('/api/calls')).body.calls;
  assert.equal(calls.find(call => call.id === 'faq-only').ownerAlert.status, 'skipped');
  const jobs = (await request(`/api/jobs?lineId=${line.id}`)).body;
  assert.equal(jobs.jobs.find(job => job.id === 'needs-owner').ownerAlert.status, 'accepted');
  assert.equal(jobs.metrics.resolved, 1);
});

test('activation with an owner alert number requires a connected SMS sender', async t => {
  const { store, request } = await fixture(t, { env: { RETELL_API_KEY: 'test-key', PUBLIC_BASE_URL: 'https://switchboard.example', ADMIN_PASSWORD: 'x'.repeat(16) }, smsSender: { configured: false } });
  let line = store.lines()[0];
  line = store.update(line.id, { ...line, phoneNumber: '+442079460000', ownerAlertNumber: '+447700900555' });
  const login = await request('/api/login', 'POST', { password: 'x'.repeat(16) }, { Host: 'switchboard.example', Origin: 'https://switchboard.example' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const result = await request(`/api/lines/${line.id}/activate`, 'POST', { revision: line.revision }, { Cookie: cookie, Host: 'switchboard.example', Origin: 'https://switchboard.example' });
  assert.equal(result.status, 503);
  assert.match(result.body.error, /owner alerts/);
});

test('signed HVAC workflow links calendar bookings and persistent customer updates while browser agents remain read-only', async t => {
  const events=new Map();let writes=0;
  const calendar={listCalendars:async()=>[{id:'hvac-test',name:'HVAC test'}],busy:async()=>[],getEvent:async(_,id)=>events.get(id),insertEvent:async(_,e)=>{writes++;const v={...e,status:'confirmed'};events.set(e.id,v);return v;}};
  const {store,url,request}=await fixture(t,{env:{RETELL_API_KEY:'test-key'},calendar,googleConnection:{connected:true,configured:true}});
  const line=store.create({demoDataset:'hvac',customerUpdatesEnabled:true,bookingEnabled:true,bookingCalendarId:'hvac-test',bookingLeadHours:0});
  store.setPrepared(line.id,{agentId:'hvac-write',revision:line.revision,version:0});
  store.setPrepared(line.id,{agentId:'hvac-browser',revision:line.revision,version:0},'testPrepared');
  const call={call_id:'hvac-http',agent_id:'hvac-write',call_type:'phone_call',call_status:'ongoing',direction:'inbound'};
  async function tool(path,name,args,override={},valid=true){const raw=JSON.stringify({name,args,call:{...call,...override}}),stamp=Date.now(),digest=createHmac('sha256','test-key').update(raw+stamp).digest('hex');const r=await fetch(url+'/api/tools/'+path,{method:'POST',headers:{'Content-Type':'application/json','x-retell-signature':valid?`v=${stamp},d=${digest}`:'bad'},body:raw});return {status:r.status,body:await r.json()};}
  assert.equal((await tool('demo/update','update_customer_record',{}, {},false)).status,401);
  assert.equal((await tool('calendar/availability','check_availability',{date:'2026-11-27'})).status,403);
  const found=(await tool('demo/lookup','lookup_demo_customer',{customerId:'HVAC-DEMO-0003'})).body;
  const changes={updateToken:found.updateToken,changes:{accessNotes:'Use the side entrance'},confirmed:true};
  assert.equal((await tool('demo/update','update_customer_record',changes)).body.status,'updated');
  assert.equal((await tool('demo/update','update_customer_record',changes,{agent_id:'hvac-browser',call_type:'web_call'})).status,403);
  const date=new Date(Date.now()+3*86400000);while([0,6].includes(date.getUTCDay()))date.setUTCDate(date.getUTCDate()+1);
  const offered=await tool('calendar/availability','check_availability',{date:date.toISOString().slice(0,10)});assert.equal(offered.status,200);assert.ok(offered.body.slots.length);
  const args={siteId:found.customer.sites[0].id,slotToken:offered.body.slots[0].token,callerName:'Demo caller',callbackNumber:'+447700900123',confirmed:true};
  assert.equal((await tool('calendar/book','book_appointment',args,{direction:'outbound'})).status,400);
  assert.equal((await tool('calendar/book','book_appointment',args)).body.status,'confirmed');
  assert.equal((await tool('calendar/book','book_appointment',args)).body.status,'confirmed');assert.equal(writes,1);
  const viewed=(await request(`/api/lines/${line.id}/demo?customerId=HVAC-DEMO-0003`)).body.customer;
  assert.equal(viewed.currentDetails.accessNotes,'Use the side entrance');assert.equal(viewed.appointments[0].status,'confirmed');
  assert.equal((await tool('calendar/book','book_appointment',args,{agent_id:'hvac-browser'})).status,403);
});

test('OAuth callback reports only safe app errors to authenticated operators and clears the error on retry',async t=>{
 const {AppError}=await import('../src/validation.mjs');let failure=new AppError(400,'Approve all requested Calendar permissions to enable availability and booking.');
 const googleConnection={configured:true,connected:false,finish:async()=>{throw failure;},begin:()=>({url:'https://accounts.google.com/oauth',state:'a'.repeat(64)})};
 const {url,request}=await fixture(t,{googleConnection});
 await request('/api/calendar/connect','POST',{});
 let response=await fetch(url+'/api/calendar/oauth/callback?state='+ 'a'.repeat(64)+'&code=private-code',{redirect:'manual'});assert.equal(response.status,303);assert.equal(response.headers.get('Location'),'/?calendar=error');
 assert.match((await request('/api/calendar/status')).body.error,/Approve all/);
 await request('/api/calendar/connect','POST',{});assert.equal((await request('/api/calendar/status')).body.error,'');
 failure=new Error('private-provider-secret');await fetch(url+'/api/calendar/oauth/callback?state='+ 'a'.repeat(64),{redirect:'manual'});assert.equal((await request('/api/calendar/status')).body.error,'Google connection failed. Try again.');
});

test('imported customers require signed calls and private approval before record changes or calendar access',async t=>{
  const sent=[],events=new Map(); let writes=0;
  const sender={configured:true,send:async(to,body)=>{sent.push({to,body});return {status:'accepted'};}};
  const calendar={listCalendars:async()=>[{id:'test',name:'Test calendar'}],busy:async()=>[],getEvent:async(_,id)=>events.get(id),insertEvent:async(_,event)=>{writes++;const e={...event,status:'confirmed'};events.set(e.id,e);return e;}};
  const {store,request,url}=await fixture(t,{env:{RETELL_API_KEY:'test-key',PUBLIC_BASE_URL:'https://switchboard.example',ADMIN_PASSWORD:'secure-test-password'},smsSender:sender,calendar,googleConnection:{configured:true,connected:true}});
  const login=await request('/api/login','POST',{password:'secure-test-password'}), headers={Cookie:login.headers.get('set-cookie').split(';')[0]};
  const line=store.create({name:'Imported client',customerRecordsEnabled:true,customerReferenceColumn:'ref',customerPhoneColumn:'mobile',customerFields:[{key:'preference',source:'preference',label:'Contact preference',readable:true,writable:true}],bookingEnabled:true,bookingCalendarId:'test',bookingLeadHours:0});
  const base=`/api/lines/${line.id}/customers`, file={format:'csv',data:'ref,mobile,preference\nAC-1,+447700900123,Morning',revision:1};
  assert.equal((await request(base)).status,401);
  assert.equal((await request(base+'/import','POST',file)).status,401);
  const preview=await request(base+'/import','POST',file,headers);assert.equal(preview.status,200);
  assert.equal((await request(base+'/import','POST',{...file,digest:preview.body.digest,confirmed:true},headers)).status,200);
  assert.equal((await request(`/api/lines/${line.id}`,'PUT',{revision:1,customerPhoneColumn:'other'},headers)).status,409);
  store.setPrepared(line.id,{agentId:'import-agent',revision:1,version:0});
  const c={call_id:'import-phone',agent_id:'import-agent',direction:'inbound',call_type:'phone_call',call_status:'ongoing',from_number:'+447700900123'};
  async function tool(path,name,args,changes={},valid=true) {
    const raw=JSON.stringify({name,args,call:{...c,...changes}}),stamp=Date.now(),digest=createHmac('sha256','test-key').update(raw+stamp).digest('hex');
    const r=await fetch(url+'/api/tools/'+path,{method:'POST',headers:{'Content-Type':'application/json','x-retell-signature':valid?`v=${stamp},d=${digest}`:'bad'},body:raw}); return {status:r.status,body:await r.json()};
  }
  assert.equal((await tool('customers/read','read_customer_record',{}, {},false)).status,401);
  assert.equal((await tool('customers/read','read_customer_record',{}, {call_type:'web_call'})).status,403);
  assert.equal((await tool('calendar/availability','check_availability',{date:'2026-11-27'})).status,403);
  const access=await tool('customers/access','request_customer_access',{mode:'existing',customerReference:'AC-1',confirmed:true});assert.equal(access.status,200);assert.equal(sent.length,1);
  const token=sent[0].body.match(/#([a-f0-9]{64})/)[1];
  assert.equal((await request('/api/identity/approval','POST',{token})).status,200);
  assert.equal((await tool('customers/read','read_customer_record',{})).body.status,'pending');
  assert.equal((await request('/api/identity/approval','POST',{token,confirmed:true},{Origin:'https://hostile.example'})).status,403);
  assert.equal((await request('/api/identity/approval','POST',{token,confirmed:true})).body.status,'verified');
  const record=(await tool('customers/read','read_customer_record',{})).body;assert.equal(record.fields.preference,'Morning');
  const save={version:record.version,changes:{preference:'After 2 pm'},confirmed:true};
  assert.equal((await tool('customers/save','save_customer_record',save)).body.status,'updated');
  const date=new Date(Date.now()+3*86400000);while([0,6].includes(date.getUTCDay()))date.setUTCDate(date.getUTCDate()+1);
  const offer=(await tool('calendar/availability','check_availability',{date:date.toISOString().slice(0,10)})).body;
  const booking={slotToken:offer.slots[0].token,callerName:'Fictional caller',callbackNumber:'+447700900123',confirmed:true};
  assert.equal((await tool('calendar/book','book_appointment',booking)).body.status,'confirmed');
  assert.equal((await tool('calendar/book','book_appointment',booking)).body.status,'confirmed');assert.equal(writes,1);
  const customer=(await request(base+'?reference=AC-1','GET',undefined,headers)).body.customer;
  assert.equal(customer.fields.preference,'After 2 pm');assert.equal(customer.appointments[0].status,'confirmed');
  assert.match([...events.values()][0].description,/Customer reference: AC-1/);assert.doesNotMatch([...events.values()][0].description,/Fictional customer:/);
  await postSignedWebhook(url,{event:'call_ended',call:{...c,call_status:'ended'}});
  assert.equal((await tool('customers/read','read_customer_record',{})).status,403);
  const analyzed={event:'call_analyzed',call:{...c,call_status:'ended',call_analysis:{call_summary:'Fictional caller changed contact preference and booked a consultation.'}}};
  await postSignedWebhook(url,analyzed);await postSignedWebhook(url,analyzed);
  const requests=(await request(`/api/lines/${line.id}/workspace/requests`,'GET',undefined,headers)).body.requests;
  assert.equal(requests.length,1);assert.equal(requests[0].customerReference,'AC-1');assert.equal(requests[0].booking.status,'confirmed');
  const browser=await request(`/api/lines/${line.id}/web-call`,'POST',{revision:1},headers);assert.equal(browser.status,200);
  assert.equal(store.profileSnapshot(store.line(line.id).testPrepared.agentId).customerRecordsEnabled,false);
});


test('company and operator authenticator login blocks password-only access, replays and reset bypass',async t=>{
  const password='a fictional operator passphrase';
  const app=await fixture(t,{env:{ADMIN_PASSWORD:password,ACCOUNT_ENCRYPTION_KEY:'ab'.repeat(32)}});
  const {accounts,mfa,store,request}=app;let clock=Date.now();mfa.now=()=>clock;
  const created=accounts.create({companyName:'MFA Demo',email:'owner@mfa.example'});
  const companyPassword='a fictional company passphrase';
  const cookie=(res,name='switchboard_session')=>res.headers.getSetCookie().find(value=>value.startsWith(name+'='))?.split(';')[0];
  let companyCookie=cookie(await request('/api/accounts/accept','POST',{token:created.token,password:companyPassword}));
  for(const credentials of [{email:'owner@mfa.example',password:companyPassword},{password}]) {
    let login=await request('/api/login','POST',credentials),session=cookie(login);
    const status=(await request('/api/status','GET',undefined,{Cookie:session})).body,subject=status.userId || 'operator';
    assert.equal((await request('/api/account/security/setup','POST',{password:'incorrect'},{Cookie:session})).status,credentials.email?401:403);
    assert.equal((await request('/api/account/security/setup','POST',{password:credentials.password},{Cookie:session})).status,200);
    const encrypted=store.db.prepare('SELECT secret FROM mfa_pending WHERE subject=?').get(subject).secret;
    const secret=mfa.decrypt(subject,encrypted),code=()=>totp(secret,Math.floor(clock/30000));
    const enabled=await request('/api/account/security/confirm','POST',{code:code()},{Cookie:session});assert.equal(enabled.status,200);
    assert.equal((await request('/api/lines','GET',undefined,{Cookie:session})).status,401,'old session revoked');
    assert.equal((await request('/api/lines','GET',undefined,{Cookie:cookie(enabled)})).status,200);
    const raw=subject==='operator' ? null : accounts.newSession(subject);
    if(raw) assert.equal((await request('/api/lines','GET',undefined,{Cookie:'switchboard_session='+raw})).status,401,'a password-only session cannot bypass enrolled MFA');
    login=await request('/api/login','POST',credentials);assert.equal(login.body.mfaRequired,true);
    assert.equal((await request('/api/lines','GET',undefined,{Cookie:cookie(login,'switchboard_mfa')})).status,401);
    assert.equal((await request('/api/login/mfa','POST',{code:code()},{Cookie:cookie(login,'switchboard_mfa')})).status,400,'enrollment code cannot be replayed');
    clock+=30000;
    const completed=await request('/api/login/mfa','POST',{code:code()},{Cookie:cookie(login,'switchboard_mfa')});assert.equal(completed.status,200);
    assert.equal((await request('/api/lines','GET',undefined,{Cookie:cookie(completed)})).status,200);
    assert.equal((await request('/api/login/mfa','POST',{code:enabled.body.recoveryCodes[0]},{Cookie:cookie(login,'switchboard_mfa')})).status,401);
    if(credentials.email) {
      companyCookie=cookie(completed);
      const reset=accounts.invite(created.company.id);
      const accepted=await request('/api/accounts/accept','POST',{token:reset.token,password:companyPassword});
      assert.equal(accepted.body.mfaRequired,true,'password reset still requires authenticator');
      assert.equal((await request('/api/lines','GET',undefined,{Cookie:companyCookie})).status,401);
      const recovered=await request('/api/login/mfa','POST',{code:enabled.body.recoveryCodes[0]},{Cookie:cookie(accepted,'switchboard_mfa')});assert.equal(recovered.status,200);
      assert.equal((await request('/api/account/security','GET',undefined,{Cookie:cookie(recovered)})).body.recoveryCodesRemaining,9);
    }
  }
});

test('webhook failure rolls back the call and all follow-ups; retry commits exactly once',async t=>{
  const app=await fixture(t,{env:{RETELL_API_KEY:'test-key'}}),{store,sms,brain,url}=app;
  let line=store.lines()[0];line=store.update(line.id,{...line,smsEnabled:true});
  store.setPrepared(line.id,{agentId:'atomic-agent',revision:line.revision,version:0});
  const event={event:'call_analyzed',call:{call_id:'atomic-call',agent_id:'atomic-agent',call_type:'phone_call',direction:'inbound',end_timestamp:Date.now(),call_analysis:{custom_analysis_data:{knowledge_gap:'Do you work on Sundays?'}}}};
  const post=()=>{const raw=JSON.stringify(event),stamp=Date.now(),digest=createHmac('sha256','test-key').update(raw+stamp).digest('hex');return fetch(url+'/api/webhooks/retell',{method:'POST',headers:{'Content-Type':'application/json','x-retell-signature':`v=${stamp},d=${digest}`},body:raw});};
  const observe=brain.observe.bind(brain);brain.observe=()=>{throw new Error('simulated database failure');};
  assert.equal((await post()).status,500);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM calls').get().n,0);assert.equal(sms.get('atomic-call'),null);
  brain.observe=observe;
  assert.equal((await post()).status,200);assert.equal((await post()).status,200);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM calls').get().n,1);
  assert.ok(sms.get('atomic-call'));assert.equal(store.db.prepare('SELECT count(*) AS n FROM brain_observations').get().n,1);
});
