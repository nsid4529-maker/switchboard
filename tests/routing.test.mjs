import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { RoutingService } from '../src/routing.mjs';
import { RetellProvider } from '../src/retell.mjs';

function fixture(t) {
  const store = new Store(':memory:', { seed: false });
  t.after(() => store.close());
  const line = store.create({ businessName: 'Demo HVAC', phoneNumber: '+442079460001' });
  store.write({ ...line, live: { agentId: 'agent-demo', version: 3, phoneNumber: line.phoneNumber } });
  let remote = { phoneNumber: line.phoneNumber, fallbackNumber: '', paused: false,
    agents: [{ agentId: 'agent-demo', version: 3 }], hasWebhook: false };
  const writes = [];
  const provider = { getRouting: async () => structuredClone(remote), setRouting: async (phone, value) => { writes.push({phone, ...value}); Object.assign(remote, value); } };
  const routing = new RoutingService({ store, provider });
  const save = (input = {}) => routing.save(line.id, { version: routing.get(line.id).version, mode: 'direct', fallbackNumber: '+442079460002', ...input }, 'owner');
  const action = (input = {}) => ({ version: routing.get(line.id).version, paused: true, confirmed: true, fallbackConfirmed: true, operationId: 'operation-123', ...input });
  return { store, line, routing, provider, remote, writes, save, action };
}

test('settings are durable and separate from the live agent and draft revision', t => {
  const f = fixture(t), before = f.store.line(f.line.id);
  const saved = f.save({mode:'missed_calls',businessNumber:'+442079460003'});
  assert.equal(saved.carrierStatus, 'setup_needed');
  assert.deepEqual(f.store.line(f.line.id), before);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(new RoutingService({store:f.store,provider:f.provider}).get(f.line.id), saved);
  assert.equal(f.routing.audit(f.line.id)[0].event, 'settings_saved');
  assert.throws(() => f.routing.save(f.line.id, {version:0,mode:'direct'}), /Routing changed/);
});

test('fallback rejects invalid numbers, receiving number, business number and another Switchboard line', t => {
  const f = fixture(t);
  f.store.create({phoneNumber:'+442079460004'});
  for (const fallbackNumber of ['02079460002',f.line.phoneNumber,'+442079460003','+442079460004'])
    assert.throws(() => f.save({mode:'all_calls',businessNumber:'+442079460003',fallbackNumber}), /fallback/);
  assert.equal(f.writes.length, 0);
});

test('pause and resume require explicit confirmation, verify provider readback and preserve assignment', async t => {
  const f = fixture(t); f.save();
  await assert.rejects(f.routing.setPaused(f.line.id, f.action({confirmed:false})), /Confirm/);
  await assert.rejects(f.routing.setPaused(f.line.id, f.action({fallbackConfirmed:false})), /Confirm/);
  const paused = await f.routing.setPaused(f.line.id, f.action(), 'owner');
  assert.equal(paused.operation.status, 'verified'); assert.equal(paused.observed.paused, true);
  const resumed = await f.routing.setPaused(f.line.id, f.action({paused:false,operationId:'operation-456'}), 'owner');
  assert.equal(resumed.operation.status, 'verified'); assert.equal(resumed.observed.paused, false);
  assert.deepEqual(f.remote.agents, [{agentId:'agent-demo',version:3}]);
  assert.equal(f.writes.length, 2);
});

test('replaying a completed operation never reapplies an old pause after resume', async t => {
  const f = fixture(t); f.save(); const input = f.action();
  await f.routing.setPaused(f.line.id, input);
  await f.routing.setPaused(f.line.id, f.action({paused:false,operationId:'operation-456'}));
  const replay = await f.routing.setPaused(f.line.id, input);
  assert.equal(replay.observed.paused, false);
  assert.equal(replay.receipt.status, 'verified');
  assert.equal(f.writes.length, 2);
  await assert.rejects(f.routing.setPaused(f.line.id, {...input,paused:false}), /different routing request/);
});

test('provider timeout followed by correct readback verifies actual success', async t => {
  const f = fixture(t); f.save();
  f.provider.setRouting = async (_, value) => { Object.assign(f.remote, value); throw Error('network timeout'); };
  const result = await f.routing.setPaused(f.line.id, f.action());
  assert.equal(result.operation.status, 'verified'); assert.equal(result.observed.paused, true);
});

test('unknown write is durable, blocks edits and replay, and can be reconciled by readback', async t => {
  const f = fixture(t); f.save(); const input = f.action();
  f.provider.setRouting = async (_, value) => { f.writes.push(value); throw Error('secret provider body'); };
  const result = await f.routing.setPaused(f.line.id, input);
  assert.equal(result.operation.status, 'uncertain'); assert.equal(result.observed, null);
  assert.doesNotMatch(JSON.stringify(result), /secret provider/);
  assert.throws(() => f.save(), /pending routing/);
  const restarted = new RoutingService({store:f.store,provider:f.provider});
  assert.equal((await restarted.setPaused(f.line.id,input)).receipt.status,'uncertain');
  assert.equal(f.writes.length, 1);
  const checked = await restarted.check(f.line.id);
  assert.equal(checked.operation.status, 'not_applied'); assert.equal(checked.observed.paused, false);
  f.save();
});

test('changed provider binding or unknown capability fails before any mutation', async t => {
  const f = fixture(t); f.save(); f.remote.agents[0].agentId = 'another-company';
  const result = await f.routing.setPaused(f.line.id, f.action());
  assert.equal(result.operation.status, 'failed'); assert.equal(f.writes.length, 0);
  f.remote.agents[0].agentId = 'agent-demo'; f.remote.paused = null;
  const unsupported = await f.routing.setPaused(f.line.id, f.action({operationId:'operation-456'}));
  assert.equal(unsupported.operation.status, 'failed'); assert.equal(f.writes.length, 0);
});

test('a concurrent request and check cannot overwrite a pending change', async t => {
  const f = fixture(t); f.save();
  let release; const gate = new Promise(resolve => { release = resolve; });
  f.provider.setRouting = async (_, value) => { await gate; Object.assign(f.remote, value); };
  const pending = f.routing.setPaused(f.line.id, f.action());
  await assert.rejects(f.routing.setPaused(f.line.id, f.action({operationId:'operation-456'})), /pending routing/);
  await assert.rejects(f.routing.check(f.line.id), /still running/);
  release(); assert.equal((await pending).operation.status, 'verified');
});

test('draft lines cannot change live routing', async t => {
  const f = fixture(t); f.save(); f.store.write({...f.store.line(f.line.id),live:null});
  await assert.rejects(f.routing.setPaused(f.line.id, f.action()), /Activate and test/);
  assert.equal(f.writes.length, 0);
});

test('Retell uses documented fields and never overwrites inbound agents', async () => {
  const calls = [];
  const provider = new RetellProvider({apiKey:'test-only',fetchImpl: async (url,init) => {
    calls.push({url,method:init.method,body:init.body && JSON.parse(init.body)});
    return new Response(JSON.stringify({phone_number:'+442079460001',inbound_agents:[{agent_id:'demo',agent_version:0}],inbound_fallback_enabled:false,fallback_number:'+442079460002'}));
  }});
  const state = await provider.getRouting('+442079460001');
  assert.equal(state.paused, false); assert.deepEqual(state.agents,[{agentId:'demo',version:0}]);
  await provider.setRouting('+442079460001',{fallbackNumber:'+442079460002',paused:true});
  assert.equal(calls[1].method,'PATCH');
  assert.deepEqual(calls[1].body,{fallback_number:'+442079460002',inbound_fallback_enabled:true});
  assert.match(calls[0].url,/get-phone-number\/%2B442079460001$/);
});
