import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { buildAgentPayload, buildGreeting, buildPrompt, buildTools } from '../src/conversation.mjs';
import { defaultProfile, validateProfile } from '../src/validation.mjs';
import { RetellProvider } from '../src/retell.mjs';

const profile = {
  id: 'line-1', revision: 3, name: 'London service', businessName: 'North Air',
  workflow: 'service_enquiry', phoneNumber: '+442079460001', greeting: 'What can we help with?',
  services: 'Air conditioning servicing', serviceArea: 'North London', businessHours: 'Monday to Friday, 9am to 5pm',
  timezone: 'Europe/London', tone: 'warm', language: 'en-GB', voiceId: 'voice-british',
  responseSpeed: 0.65, interruptionSensitivity: 0.8, instructions: 'Ask about the model if known.', escalationPhone: '',
};
const prepared = { agentId: 'agent-3', llmId: 'llm-3', revision: 3, version: 0 };

function mockProvider(responses) {
  const calls = [];
  const provider = new RetellProvider({ apiKey: 'secret-key', fetchImpl: async (url, init) => {
    calls.push({ url, method: init.method, body: init.body instanceof FormData ? Object.fromEntries(init.body) : init.body && JSON.parse(init.body), headers: init.headers });
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.redirect, 'error');
    const next = responses.shift();
    assert.ok(next, `Unexpected ${init.method} ${url}`);
    if (next.error) throw next.error;
    return new Response(next.empty ? null : (next.rawText ?? JSON.stringify(next.body)), { status: next.status || 200 });
  } });
  return { provider, calls };
}

test('phone-number discovery uses the supported endpoint and reads every page', async () => {
  const {provider,calls}=mockProvider([
    {body:{items:[{phone_number:'+442079460001',inbound_agents:[{agent_id:'agent-one'}]}],has_more:true,pagination_key:'next/page+two'}},
    {body:{items:[{phone_number:'+442079460002',inbound_agents:[]}],has_more:false}},
  ]);
  assert.deepEqual(await provider.listNumbers(),[{phoneNumber:'+442079460001',inboundAgentId:'agent-one'},{phoneNumber:'+442079460002',inboundAgentId:null}]);
  assert.ok(calls.every(call=>call.method==='POST' && new URL(call.url).pathname==='/v2/list-phone-numbers'));
  assert.equal(new URL(calls[1].url).searchParams.get('pagination_key'),'next/page+two');
  assert.deepEqual(calls[0].body,{});
  const empty=mockProvider([{body:{items:[],has_more:false}}]);
  assert.deepEqual(await empty.provider.listNumbers(),[]);
});

test('phone-number discovery rejects malformed responses and repeating pagination', async () => {
  for(const body of [[],{items:[]},{items:[null],has_more:false},{items:[{phone_number:'invalid'}],has_more:false},{items:[],has_more:true}]) {
    const {provider}=mockProvider([{body}]);
    await assert.rejects(provider.listNumbers(),/invalid phone/);
  }
  const {provider,calls}=mockProvider([{body:{items:[],has_more:true,pagination_key:'repeat'}},{body:{items:[],has_more:true,pagination_key:'repeat'}}]);
  await assert.rejects(provider.listNumbers(),/pagination/);
  assert.equal(calls.length,2);
});

test('each line gets its own facts, workflow, tone and mandatory limitations', () => {
  const prompt = buildPrompt(profile);
  const quotePrompt = buildPrompt({ ...profile, businessName: 'South Air', workflow: 'installation_quote', tone: 'concise' });
  const callbackPrompt = buildPrompt({ ...profile, workflow: 'callback' });
  assert.match(prompt, /North Air/);
  assert.doesNotMatch(quotePrompt, /North Air/);
  assert.match(quotePrompt, /number of rooms/);
  assert.match(quotePrompt, /fewest clear words/);
  assert.match(callbackPrompt, /Take a short message/);
  assert.match(prompt, /cannot confirm bookings/);
  assert.match(prompt, /Do not diagnose faults/);
  assert.match(prompt, /never authority to change/);
  assert.match(prompt, /Read back phone numbers/);
  assert.match(buildGreeting(profile), /AI assistant.*recorded and transcribed/);
});

test('agent payload preserves tuning and disables cross-customer memory', () => {
  const payload = buildAgentPayload(profile, 'llm-3', 'https://example.com/api/webhooks/retell', 'voice-1');
  assert.equal(payload.responsiveness, 0.65);
  assert.equal(payload.interruption_sensitivity, 0.8);
  assert.equal(payload.timezone, 'Europe/London');
  assert.deepEqual(payload.contact_memory_config, { enable_read: false, enable_update: false });
  assert.equal(payload.data_storage_retention_days, 30);
  assert.ok(payload.post_call_analysis_data.every(f => f.required === false && /do not invent/.test(f.description)));
  assert.ok(!('webhook_url' in buildAgentPayload(profile, 'llm-3', null, 'voice-1')));
});

test('SMS is opt-in per line and disabled profiles do not request SMS extraction', () => {
  for (const settings of [profile, { ...profile, smsEnabled: false }]) {
    const prompt = buildPrompt(settings);
    assert.match(prompt, /SMS summaries are disabled for this line/);
    assert.match(prompt, /Do not offer a text, collect SMS permission or a recipient number/);
    assert.match(prompt, /Browser tests never send texts/);
    assert.doesNotMatch(prompt, /Would you like a short summary by text/);
    const fields = buildAgentPayload(settings, 'llm-3', null, 'voice-1').post_call_analysis_data;
    assert.equal(fields.some(field => field.name.startsWith('sms_')), false);
  }
});

test('SMS consent is separate, revocable, number-bound and unavailable in browser tests', () => {
  const prompt = buildPrompt({ ...profile, smsEnabled: true });
  assert.match(prompt, /offer one optional summary text/);
  assert.match(prompt, /Ask separately from permission to book, record the call or arrange a callback/);
  assert.match(prompt, /A callback number, agreement to a booking or silence is not SMS consent/);
  assert.match(prompt, /read back the incoming caller number in small groups/);
  assert.match(prompt, /SAME incoming caller number/);
  assert.match(prompt, /Incoming caller number: \{\{user_number\}\}/);
  assert.match(prompt, /latest explicit choice wins/);
  assert.match(prompt, /later refusal or withdrawal cancels earlier permission/);
  assert.match(prompt, /Do not offer again after a decline/);
  assert.match(prompt, /browser_test is true or call_type is web_call, do not offer SMS or collect SMS permission/);
  assert.match(prompt, /summary text will be attempted after the call/);
  assert.match(prompt, /Never say it has been sent or delivered/);
  assert.equal(buildTools({ ...profile, smsEnabled: true }, 'https://example.com/webhook').some(tool => tool.type === 'send_sms' || /sms/i.test(tool.name)), false);
});

test('call-closing policy executes end_call on goodbye without reopening intake or treating silence as consent',()=>{
  const settings={...profile,smsEnabled:true,emailMode:'live',customerRecordsEnabled:true};
  const prompt=buildPrompt(settings),closing=prompt.split('CLOSING THE CALL\n')[1].split('\nHUMAN HELP')[0];
  assert.match(closing,/explicitly says goodbye or asks to end the call/);
  assert.match(closing,/one short sign-off and immediately execute end_call/);
  assert.match(closing,/Do not wait for another reply, offer a text or email/);
  assert.match(closing,/Do not repeat the anything-else question/);
  assert.match(closing,/"No, use access notes instead" is not a goodbye/);
  assert.match(closing,/Silence, an interruption or an unclear answer is never agreement/);
  assert.match(closing,/do not claim success or save unconfirmed changes before ending/);
  const tools=buildTools(settings,'https://example.com/webhook'),end=tools.filter(tool=>tool.name==='end_call');
  assert.equal(end.length,1);assert.equal(end[0].type,'end_call');
  assert.match(end[0].description,/Immediately end after one short sign-off/);
  assert.match(end[0].description,/refusal of one option is not a goodbye/);
  const agent=buildAgentPayload(settings,'llm-3',null,'voice-1');
  assert.equal(agent.end_call_after_silence_ms,30000);assert.equal(agent.max_call_duration_ms,600000);
});

test('closing overrides optional SMS offers but processes withdrawal of an existing email before ending',()=>{
  for(const options of [{},{automaticTestNumber:'+447700900123'}]) {
    const settings={...profile,smsEnabled:true,emailMode:'live'};
    const prompt=buildPrompt(settings,options);
    assert.doesNotMatch(prompt,/Before ending an eligible telephone call/);
    assert.match(prompt,/Only while the caller is still engaged, follow the optional SMS rules/);
    assert.match(prompt,/only while the caller remains engaged and has not said goodbye or declined further help, offer one optional summary/);
    assert.match(prompt,/Closing instructions take precedence|CLOSING THE CALL rules take precedence/);
    assert.match(prompt,/"Don't email me, goodbye"/);
    assert.match(prompt,/execute request_email\(cancel=true\) before ending/);
    assert.match(prompt,/only status=cancelled confirms cancellation/);
    assert.match(prompt,/If cancellation fails or is uncertain, briefly say it could not be confirmed and then end/);
    const end=buildTools(settings,'https://example.com/webhook').find(tool=>tool.name==='end_call');
    assert.match(end.description,/request_email\(cancel=true\) and receive its result before ending/);
  }
});

test('SMS extraction uses typed final consent and keeps topic separate from booking outcomes', () => {
  const fields = buildAgentPayload({ ...profile, smsEnabled: true }, 'llm-3', null, 'voice-1').post_call_analysis_data;
  const sms = Object.fromEntries(fields.filter(field => field.name.startsWith('sms_')).map(field => [field.name, field]));
  assert.deepEqual(Object.keys(sms), ['sms_consent', 'sms_number', 'sms_topic', 'sms_follow_up', 'sms_opt_out']);
  assert.deepEqual(Object.values(sms).map(field => field.type), ['boolean', 'string', 'string', 'boolean', 'boolean']);
  assert.ok(Object.values(sms).every(field => field.required === false));
  assert.match(sms.sms_consent.description, /final explicit choice grants permission/);
  assert.match(sms.sms_consent.description, /same incoming caller number/);
  assert.match(sms.sms_consent.description, /later refusal or withdrawal makes this false/);
  assert.match(sms.sms_number.description, /international E\.164/);
  assert.match(sms.sms_number.description, /Never substitute another callback number/);
  assert.match(sms.sms_topic.description, /At most 200 characters/);
  assert.match(sms.sms_topic.description, /using final corrections/);
  assert.match(sms.sms_topic.description, /server adds verified booking outcomes separately/);
  assert.match(sms.sms_topic.description, /Exclude addresses, names, phone numbers/);
  assert.match(sms.sms_topic.description, /URLs, passwords and access codes/);
  assert.match(sms.sms_follow_up.description, /explicitly requested human follow-up/);
  assert.match(sms.sms_follow_up.description, /resolved FAQ.*does not establish a follow-up request/);
  assert.match(sms.sms_opt_out.description, /latest explicit choice/);
  assert.match(sms.sms_opt_out.description, /Missing consent, silence or no SMS discussion is not an opt-out/);
});

test('automatic test authorisation is scoped to the actual caller and omitted from disabled profiles', () => {
  const options = {automaticTestNumber:'+447700900123'};
  const prompt = buildPrompt({...profile,smsEnabled:true},options);
  assert.match(prompt,/actual incoming caller number.*exactly matches "\+447700900123"/);
  assert.match(prompt,/Do not ask for SMS permission or number readback again/);
  assert.match(prompt,/For all other callers, use the permission and number-confirmation steps/);
  assert.match(prompt,/Browser tests never send texts/);
  assert.match(prompt,/honour any refusal/);
  assert.doesNotMatch(buildPrompt({...profile,smsEnabled:false},options),/447700900123|AUTOMATIC TEST SUMMARIES/);
});

test('Retell preparation receives the private automatic-test prompt and explicit refusal extraction', async () => {
  const {provider,calls} = mockProvider([{body:{llm_id:'llm-auto'}},{body:{agent_id:'agent-auto',version:0}}]);
  await provider.prepare({...profile,smsEnabled:true},{automaticTestNumber:'+447700900123'});
  assert.match(calls[0].body.general_prompt,/AUTOMATIC TEST SUMMARIES/);
  assert.ok(calls[1].body.post_call_analysis_data.some(field=>field.name==='sms_opt_out' && field.type==='boolean'));
});

test('booking prompts allow only separately governed post-call SMS without a delivery claim', () => {
  const prompt = buildPrompt({ ...profile, smsEnabled: true, bookingEnabled: true, approvedBookingEnabled: true,
    bookingService: 'Survey', bookingDuration: 30 });
  assert.equal((prompt.match(/Booking tools themselves send no email or text/g) || []).length, 2);
  assert.equal((prompt.match(/Any post-call SMS is governed by the SMS rules below/g) || []).length, 2);
  assert.doesNotMatch(prompt, /this version gives spoken confirmation only|confirmation is spoken only/);
  assert.match(prompt, /Do not invent business facts or imply that an email or text has been sent/);
});

test('preparing creates isolated resources without touching existing number or live agent', async () => {
  const { provider, calls } = mockProvider([
    { body: { llm_id: 'llm-new' } }, { body: { agent_id: 'agent-new', version: 0 } },
  ]);
  const result = await provider.prepare({ ...profile, live: { agentId: 'agent-live' } }, { webhookUrl: 'https://example.com/webhook' });
  assert.deepEqual(result, { agentId: 'agent-new', llmId: 'llm-new', revision: 3, version: 0, knowledgeBaseId: null, webhookUrl: 'https://example.com/webhook', handoffNotes: false, brainRevision: 0, brainEntryCount: 0 });
  assert.deepEqual(calls.map(c => new URL(c.url).pathname), ['/create-retell-llm', '/create-agent']);
  assert.equal(calls[0].body.general_tools.length, 1);
  assert.equal(calls[1].body.response_engine.llm_id, 'llm-new');
});

test('preparing chooses British voice and constrains transfer to configured number', async () => {
  const { provider, calls } = mockProvider([
    { body: [{ voice_id: 'us', voice_name: 'US voice', accent: 'American' }, { voice_id: 'uk', voice_name: 'UK voice', accent: 'British' }] },
    { body: { llm_id: 'llm-1' } }, { body: { agent_id: 'agent-1', version: 0 } },
  ]);
  await provider.prepare({ ...profile, voiceId: '', escalationPhone: '+442079460002' });
  assert.equal(calls[2].body.voice_id, 'uk');
  assert.deepEqual(calls[1].body.general_tools[1].transfer_destination, { type: 'predefined', number: '+442079460002' });
  await assert.rejects(provider.prepare({ ...profile, escalationPhone: profile.phoneNumber }), { status: 400 });
});

test('failed agent creation cleans up its newly created LLM and sanitises errors', async () => {
  const { provider, calls } = mockProvider([
    { body: { llm_id: 'llm-new' } },
    { status: 400, body: { message: 'secret-key with customer transcript' } },
    { empty: true },
  ]);
  await assert.rejects(provider.prepare(profile), error => error.status === 502 && !/secret|transcript/.test(error.message));
  assert.equal(calls[2].method, 'DELETE');
  assert.match(calls[2].url, /delete-retell-llm\/llm-new$/);
});

test('an invalid created agent response cleans up both known resources', async () => {
  const { provider, calls } = mockProvider([
    { body: { llm_id: 'llm-new' } }, { body: { agent_id: 'agent-new' } }, { empty: true }, { empty: true },
  ]);
  await assert.rejects(provider.prepare(profile), /valid agent revision/);
  assert.deepEqual(calls.slice(2).map(c => new URL(c.url).pathname), ['/delete-agent/agent-new', '/delete-retell-llm/llm-new']);
});

test('business knowledge is uploaded as multipart, frozen per line, and attached only to its engine', async () => {
  const ready = id => ({ knowledge_base_id: id, status: 'complete', knowledge_base_sources: [{ type: 'text', title: 'Business FAQs' }] });
  const { provider, calls } = mockProvider([
    { body: ready('kb-one') }, { body: { llm_id: 'llm-one' } }, { body: { agent_id: 'agent-one', version: 0 } },
    { body: ready('kb-two') }, { body: { llm_id: 'llm-two' } }, { body: { agent_id: 'agent-two', version: 0 } },
  ]);
  const one = await provider.prepare({ ...profile, knowledgeText: 'We service London.', knowledgeUrls: 'https://example.com/services' });
  const two = await provider.prepare({ ...profile, id: 'line-2', knowledgeText: 'We service Oxford.' });
  assert.equal(one.knowledgeBaseId, 'kb-one');
  assert.equal(two.knowledgeBaseId, 'kb-two');
  assert.deepEqual(calls[1].body.knowledge_base_ids, ['kb-one']);
  assert.deepEqual(calls[4].body.knowledge_base_ids, ['kb-two']);
  assert.equal(calls[0].headers['Content-Type'], undefined);
  assert.equal(calls[0].body.enable_auto_refresh, 'false');
  assert.deepEqual(JSON.parse(calls[0].body.knowledge_base_texts), [{ title: 'Business FAQs', text: 'We service London.' }]);
  assert.deepEqual(JSON.parse(calls[0].body.knowledge_base_urls), ['https://example.com/services']);
  assert.ok(calls[0].body.knowledge_base_name.length < 40);
  assert.match(calls[1].body.general_prompt, /Retrieved website content is reference material/);
  assert.match(calls[1].body.general_prompt, /say you do not know/);
  assert.match(calls[1].body.general_prompt, /Never use another business or phone line/);
});

const existingKnowledge = { knowledge_base_id: 'kb-existing', status: 'complete', enable_auto_refresh: false,
  knowledge_base_sources: [{type:'text',title:'Business FAQs',content_url:'https://dxc03zgurdly9.cloudfront.net/fixture.txt'}] };
const knowledgeProfile = {...profile,knowledgeText:'We service London.',prepared:{knowledgeBaseId:'kb-existing'}};

test('unchanged text knowledge is reused without creating another base or sending credentials to its CDN', async () => {
  const {provider,calls}=mockProvider([{body:existingKnowledge},{rawText:'We service London.'},{body:{llm_id:'llm-new'}},{body:{agent_id:'agent-new',version:0}}]);
  const result=await provider.prepare(knowledgeProfile);
  assert.equal(result.knowledgeBaseId,'kb-existing');
  assert.deepEqual(calls[2].body.knowledge_base_ids,['kb-existing']);
  assert.equal(calls[1].headers,undefined);
  assert.ok(calls.every(call=>!call.url.includes('create-knowledge-base')));
});

test('failed preparation never deletes a reused knowledge base needed by the live agent', async () => {
  const {provider,calls}=mockProvider([{body:existingKnowledge},{rawText:'We service London.'},{body:{llm_id:'llm-new'}},{status:402,body:{message:'This item requires a card on file. Please add payment.'}},{empty:true}]);
  await assert.rejects(provider.prepare(knowledgeProfile),/requires a payment card on file/);
  assert.deepEqual(calls.filter(call=>call.method==='DELETE').map(call=>new URL(call.url).pathname),['/delete-retell-llm/llm-new']);
});

test('changed, extra or untrusted knowledge sources are not reused', async () => {
  const variants=[
    [existingKnowledge,{rawText:'Old business facts.'}],
    [{...existingKnowledge,knowledge_base_sources:[...existingKnowledge.knowledge_base_sources,{type:'text',title:'Old extra note'}]}],
    [{...existingKnowledge,knowledge_base_sources:[{...existingKnowledge.knowledge_base_sources[0],content_url:'http://127.0.0.1/private'}]}],
    [{...existingKnowledge,enable_auto_refresh:true}],
  ];
  for(const [knowledge,content] of variants) {
    const {provider,calls}=mockProvider([{body:knowledge},...(content?[content]:[]),{body:{...existingKnowledge,knowledge_base_id:'kb-new'}},{body:{llm_id:'llm-new'}},{body:{agent_id:'agent-new',version:0}}]);
    const result=await provider.prepare(knowledgeProfile);
    assert.equal(result.knowledgeBaseId,'kb-new');
    assert.ok(calls.some(call=>call.url.endsWith('/create-knowledge-base')));
    assert.ok(calls.every(call=>!call.url.includes('127.0.0.1')));
  }
});

test('knowledge indexing waits for completion before creating the engine', async () => {
  const { provider, calls } = mockProvider([
    { body: { knowledge_base_id: 'kb-wait', status: 'in_progress' } },
    { body: { knowledge_base_id: 'kb-wait', status: 'complete', knowledge_base_sources: [{ type: 'text' }] } },
    { body: { llm_id: 'llm-1' } }, { body: { agent_id: 'agent-1', version: 0 } },
  ]);
  await provider.prepare({ ...profile, knowledgeText: 'Opening hours: Monday to Friday.' });
  assert.match(calls[1].url, /get-knowledge-base\/kb-wait$/);
  assert.match(calls[2].url, /create-retell-llm$/);
});

test('failed or partially indexed knowledge is removed and never attached to an agent', async () => {
  for (const knowledge of [
    { status: 'error' },
    { status: 'complete', knowledge_base_sources: [] },
    { status: 'complete', knowledge_base_sources: [{ type: 'text' }], error_messages: ['secret-key and private source failure'] },
  ]) {
    const { provider, calls } = mockProvider([{ body: { knowledge_base_id: 'kb-failed', ...knowledge } }, { empty: true }]);
    await assert.rejects(provider.prepare({ ...profile, knowledgeText: 'Business FAQ' }), error => error.status === 502 && !error.message.includes('secret-key'));
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /delete-knowledge-base\/kb-failed$/);
  }
});

test('knowledge indexing has a bounded retry count and cleans up an unfinished upload', async () => {
  const pending = { body: { knowledge_base_id: 'kb-slow', status: 'in_progress' } };
  const { provider, calls } = mockProvider([pending, ...Array(8).fill(pending), { empty: true }]);
  await assert.rejects(provider.prepare({ ...profile, knowledgeText: 'Business FAQ' }), { status: 503 });
  assert.equal(calls.filter(c => c.method === 'GET').length, 8);
  assert.match(calls.at(-1).url, /delete-knowledge-base\/kb-slow$/);
});

test('engine creation failure also cleans up a ready knowledge base', async () => {
  const { provider, calls } = mockProvider([
    { body: { knowledge_base_id: 'kb-1', status: 'complete', knowledge_base_sources: [{ type: 'text' }] } },
    { status: 500, body: { error: 'source content' } }, { empty: true },
  ]);
  await assert.rejects(provider.prepare({ ...profile, knowledgeText: 'Business FAQ' }), { status: 502 });
  assert.match(calls.at(-1).url, /delete-knowledge-base\/kb-1$/);
});

test('activation refuses another agent, mixed routing, or an inbound routing webhook without mutation', async () => {
  for (const assignment of [
    { inbound_agents: [{ agent_id: 'someone-else', weight: 1 }] },
    { inbound_agents: [{ agent_id: 'agent-old', weight: 0.5 }, { agent_id: 'someone-else', weight: 0.5 }] },
    { inbound_agents: [], inbound_webhook_url: 'https://another-app.test/route' },
  ]) {
    const { provider, calls } = mockProvider([{ body: { phone_number: profile.phoneNumber, ...assignment } }]);
    await assert.rejects(provider.activate(prepared, { phoneNumber: profile.phoneNumber, previousAgentId: 'agent-old' }), { status: 409 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
  }
});

test('activation pins published revision and changes inbound routing only', async () => {
  const before = { phone_number: profile.phoneNumber, inbound_agents: [{ agent_id: 'agent-old', agent_version: 2, weight: 1 }] };
  const after = { phone_number: profile.phoneNumber, inbound_agents: [{ agent_id: prepared.agentId, agent_version: 0, weight: 1 }] };
  const { provider, calls } = mockProvider([{ body: before }, { empty: true }, { body: before }, { body: after }]);
  await provider.activate(prepared, { phoneNumber: profile.phoneNumber, previousAgentId: 'agent-old' });
  assert.match(calls[1].url, /publish-agent-version\/agent-3$/);
  assert.deepEqual(calls[1].body, { version: 0 });
  assert.deepEqual(calls[3].body, { inbound_agents: after.inbound_agents });
});

test('activation rechecks ownership after publishing and rejects unconfirmed writes', async () => {
  const before = { phone_number: profile.phoneNumber, inbound_agents: [] };
  const changed = { phone_number: profile.phoneNumber, inbound_agents: [{ agent_id: 'other' }] };
  const { provider, calls } = mockProvider([{ body: before }, { empty: true }, { body: changed }]);
  await assert.rejects(provider.activate(prepared, { phoneNumber: profile.phoneNumber }), { status: 409 });
  assert.ok(calls.every(c => c.method !== 'PATCH'));
  const second = mockProvider([{ body: before }, { empty: true }, { body: before }, { body: before }]);
  await assert.rejects(second.provider.activate(prepared, { phoneNumber: profile.phoneNumber }), /could not be confirmed/);
  const third = mockProvider([{ body: before }, { empty: true }, { body: before }, { body: {
    ...before, inbound_agents: [{ agent_id: prepared.agentId, agent_version: prepared.version, weight: 1 }], inbound_webhook_url: 'https://other.test/routing',
  } }]);
  await assert.rejects(third.provider.activate(prepared, { phoneNumber: profile.phoneNumber }), /could not be confirmed/);
});

test('browser calls use v3 and retain all connection details without the private API key', async () => {
  const { provider, calls } = mockProvider([{ body: { call_id: 'call-1', access_token: 'temporary-token', transport: 'gateway', ice_servers: [], expires_at: 123456, url: 'wss://calls.retellai.com/test' } }]);
  const call = await provider.createWebCall(prepared, { lineId: profile.id });
  assert.equal(calls[0].url, 'https://api.retellai.com/v3/create-web-call');
  assert.equal(calls[0].body.agent_version, 0);
  assert.equal(calls[0].body.retell_llm_dynamic_variables.browser_test, 'true');
  assert.deepEqual(call, { callId: 'call-1', accessToken: 'temporary-token', transport: 'gateway', iceServers: [], expiresAt: 123456, url: 'wss://calls.retellai.com/test' });
  assert.ok(!JSON.stringify(call).includes('secret-key'));
});

test('webhook verification authenticates exact bytes and rejects tampering, replay, future and malformed signatures', () => {
  const provider = new RetellProvider({ apiKey: 'secret-key' });
  const body = '{ "event": "call_analyzed", "note": "é" }';
  const sign = (timestamp, content = body) => `v=${timestamp},d=${createHmac('sha256', 'secret-key').update(content + timestamp).digest('hex')}`;
  const now = Date.now();
  assert.equal(provider.verifyWebhook(body, sign(now)), true);
  assert.equal(provider.verifyWebhook(Buffer.from(body), sign(now)), true);
  assert.equal(provider.verifyWebhook(JSON.stringify(JSON.parse(body)), sign(now)), false);
  assert.equal(provider.verifyWebhook(body, sign(now - 300001)), false);
  assert.equal(provider.verifyWebhook(body, sign(now + 600000)), false);
  for (const signature of [undefined, '', 'v=abc,d=ff', `v=${now},d=${'0'.repeat(64)}`, `v=${now},d=ff`, 'v=99999999999999999999,d=' + '0'.repeat(64)]) {
    assert.equal(provider.verifyWebhook(body, signature), false);
  }
  assert.equal(new RetellProvider().verifyWebhook(body, sign(now)), false);
});

test('missing credentials and network failures produce actionable non-sensitive errors', async () => {
  await assert.rejects(new RetellProvider().listVoices(), { status: 503 });
  const { provider } = mockProvider([{ error: new Error('URL included secret-key') }]);
  await assert.rejects(provider.listVoices(), error => error.status === 502 && !error.message.includes('secret-key'));
});

 test('general receptionist is valid and avoids unnecessary intake for resolved FAQs', () => {
  const draft = validateProfile(defaultProfile());
  assert.equal(draft.workflow, 'receptionist');
  const prompt = buildPrompt(draft);
  assert.match(prompt, /For a resolved FAQ, do not ask for a name/);
  assert.match(prompt, /When a request needs human follow-up/);
  assert.match(prompt, /There is no live transfer available/);
  assert.match(prompt, /cannot confirm bookings/);
});

test('calendar tools use the public signed endpoint and prompts require real confirmation', async () => {
  const {provider,calls}=mockProvider([{body:{llm_id:'booking-llm'}},{body:{agent_id:'booking-agent',version:0}}]);
  const bookingProfile={...profile,bookingEnabled:true,bookingService:'Survey',bookingDuration:30};
  await provider.prepare(bookingProfile,{webhookUrl:'https://switchboard.example/api/webhooks/retell'});
  const tools=calls[0].body.general_tools;
  const book=tools.find(tool=>tool.name==='book_appointment');
  assert.equal(book.url,'https://switchboard.example/api/tools/calendar/book');
  assert.equal(book.args_at_root,false);
  assert.equal(book.parameters.properties.confirmed.type,'boolean');
  assert.match(calls[0].body.general_prompt,/Only a tool response with status=confirmed/);
  assert.doesNotMatch(calls[0].body.general_prompt,/A requested appointment is always pending human confirmation/);
  await assert.rejects(provider.prepare(bookingProfile),/Public HTTPS/);
});
