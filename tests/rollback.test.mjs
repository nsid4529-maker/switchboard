import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { RetellProvider } from '../src/retell.mjs';

const phoneNumber = '+442079460001';
const webhookUrl = 'https://switchboard.example/api/webhooks/retell';
const expected = line => ({revision:line.revision, liveAgentId:line.live.agentId, previousAgentId:line.previousLive?.agentId});
function prepare(store, line, agentId, version) {
  return store.setPrepared(line.id,{agentId,version,revision:line.revision,webhookUrl});
}

test('restore swaps exact live versions durably without overwriting a newer saved draft', t => {
  const directory = mkdtempSync(join(tmpdir(),'switchboard-rollback-'));
  let store = new Store(join(directory,'store.sqlite'));
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  let line = store.lines()[0];
  line = store.update(line.id,{revision:line.revision,phoneNumber});
  prepare(store,line,'agent-original',7); store.setLive(line.id);
  line = store.update(line.id,{revision:line.revision,tone:'concise'});
  prepare(store,line,'agent-replacement',2);
  line = store.setLive(line.id);
  assert.equal(line.previousLive.agentId,'agent-original');
  assert.equal(line.previousLive.version,7);
  assert.equal(store.setLive(line.id).previousLive.agentId,'agent-original');
  line = store.update(line.id,{revision:line.revision,instructions:'An unpublished draft.'});
  const draft = {...line};
  const request = expected(line);
  line = store.restoreLive(line.id,request);
  assert.equal(line.live.agentId,'agent-original'); assert.equal(line.live.version,7);
  assert.equal(line.previousLive.agentId,'agent-replacement');
  assert.equal(line.revision,draft.revision); assert.equal(line.instructions,draft.instructions);
  assert.deepEqual(line.prepared,draft.prepared);
  assert.throws(()=>store.restoreLive(line.id,request),/live version changed/);
  store.close(); store = new Store(join(directory,'store.sqlite'));
  line = store.line(line.id);
  assert.equal(line.live.version,7);
  const restoredAgain = store.restoreLive(line.id,expected(line));
  assert.equal(restoredAgain.live.agentId,'agent-replacement');
  assert.equal(restoredAgain.live.version,2);
  assert.equal(restoredAgain.previousLive.agentId,'agent-original');
});

test('legacy live metadata is recovered only from its matching prepared version', t => {
  const store = new Store(':memory:'); t.after(()=>store.close());
  let line = store.lines()[0];
  line = store.update(line.id,{revision:line.revision,phoneNumber});
  line = prepare(store,line,'legacy-agent',4);
  line = store.write({...line,live:{agentId:'legacy-agent',revision:line.revision,phoneNumber,activatedAt:'2026-11-24T12:00:00Z'}});
  line = store.update(line.id,{revision:line.revision,tone:'concise'});
  prepare(store,line,'new-agent',0);
  line = store.setLive(line.id);
  assert.equal(line.previousLive.version,4);
  assert.equal(store.rollbackTarget(line.id,expected(line)).agentId,'legacy-agent');
  const other = store.lines()[1];
  const unknown = store.write({...other,phoneNumber:'+442079460002',live:{agentId:'unknown-version',revision:1,phoneNumber:'+442079460002'},prepared:null});
  prepare(store,unknown,'new-for-unknown',0);
  const updated = store.setLive(unknown.id);
  assert.equal(updated.previousLive,null);
  assert.throws(()=>store.rollbackTarget(updated.id,expected(updated)),/No verified previous/);
});

test('rollback rejects stale drafts, unknown versions, cross-line snapshots and changed numbers', t => {
  const store = new Store(':memory:'); t.after(()=>store.close());
  let line = store.lines()[0];
  line = store.update(line.id,{revision:line.revision,phoneNumber});
  prepare(store,line,'first-agent',0); store.setLive(line.id);
  line = store.update(line.id,{revision:line.revision,tone:'concise'});
  prepare(store,line,'second-agent',0); line = store.setLive(line.id);
  assert.throws(()=>store.rollbackTarget(line.id,{...expected(line),revision:line.revision-1}),/Settings changed/);
  const original = line;
  for (const previousLive of [{...line.previousLive,version:undefined},{...line.previousLive,agentId:'unrelated-agent'},{...line.previousLive,phoneNumber:'+442079460002'}]) {
    line=store.write({...original,previousLive});
    assert.throws(()=>store.rollbackTarget(line.id,expected(line)),{status:409});
  }
});

test('restoring a published Retell version verifies exact version and ownership without republishing', async () => {
  const prepared = {agentId:'old-agent',version:4,webhookUrl};
  const before = {phone_number:phoneNumber,inbound_agents:[{agent_id:'current-agent',agent_version:0,weight:1}]};
  const after = {phone_number:phoneNumber,inbound_agents:[{agent_id:'old-agent',agent_version:4,weight:1}]};
  const calls=[];
  const responses=[before,{agent_id:'old-agent',version:4,is_published:true,webhook_url:webhookUrl},before,after];
  const provider = new RetellProvider({apiKey:'test-only',fetchImpl:async(url,options)=>{
    calls.push({url,method:options.method,body:options.body&&JSON.parse(options.body)});
    assert.ok(responses.length,'Unexpected provider request');
    return new Response(JSON.stringify(responses.shift()));
  }});
  await provider.activate(prepared,{phoneNumber,previousAgentId:'current-agent',restorePublished:true});
  assert.match(calls[1].url,/get-agent\/old-agent\?version=4$/);
  assert.deepEqual(calls.map(call=>call.method),['GET','GET','GET','PATCH']);
  assert.deepEqual(calls[3].body,{inbound_agents:after.inbound_agents});
});

test('rollback refuses missing, unpublished or mismatched provider versions before changing routing', async () => {
  for (const agent of [null,{agent_id:'old-agent',version:4,is_published:false},{agent_id:'old-agent',version:5,is_published:true},{agent_id:'different',version:4,is_published:true},{agent_id:'old-agent',version:4,is_published:true,webhook_url:'https://wrong.example/webhook'}]) {
    const calls=[];
    const provider = new RetellProvider({apiKey:'test-only',fetchImpl:async(url,options)=>{
      calls.push(options.method);
      return new Response(JSON.stringify(calls.length===1?{phone_number:phoneNumber,inbound_agents:[{agent_id:'current-agent'}]}:agent));
    }});
    await assert.rejects(provider.activate({agentId:'old-agent',version:4,webhookUrl},{phoneNumber,previousAgentId:'current-agent',restorePublished:true}),/could not be verified/);
    assert.deepEqual(calls,['GET','GET']);
  }
});
