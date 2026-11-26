import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Store } from '../src/store.mjs';
import { Brain } from '../src/brain.mjs';
import { EnterpriseDemo, demoDataset } from '../src/demo.mjs';
import { defaultProfile, validateProfile } from '../src/validation.mjs';
import { buildTools, buildPrompt, buildGreeting } from '../src/conversation.mjs';
import { RetellProvider } from '../src/retell.mjs';
import { createApp } from '../server.mjs';

function setup(t) {
  const store = new Store(':memory:', { seed: false });
  t.after(() => store.close());
  const vf = store.create({ name: 'Vodafone example', demoDataset: 'vodafone' });
  const ba = store.create({ name: 'BA example', demoDataset: 'british_airways' });
  store.setPrepared(vf.id, { agentId: 'vf-agent', version: 0, revision: vf.revision });
  store.setPrepared(ba.id, { agentId: 'ba-agent', version: 0, revision: ba.revision });
  const call = { call_id: 'fictional-call', agent_id: 'vf-agent', call_type: 'web_call', call_status: 'ongoing' };
  return { store, vf, ba, call, demo: new EnterpriseDemo(store) };
}

test('datasets contain 1,000 scoped fictional customers with consistent invoice totals and linked action targets', () => {
  for (const name of ['vodafone', 'british_airways']) {
    const data = demoDataset(name);
    assert.equal(data.customers.size, 500);
    assert.equal(data.asOf, '2026-11-24');
    for (const customer of data.customers.values()) {
      assert.equal(customer.synthetic, true);
      assert.match(customer.email, /@example\.invalid$/);
      assert.equal(customer.history.length, 4);
      for (const invoice of customer.invoices || []) assert.equal(invoice.totalPence, invoice.lineItems.reduce((sum, item) => sum + item.amountPence, 0));
      for (const action of customer.availableActions) {
        assert.ok(customer.cases.some(item => item.id === action.targetId));
        assert.equal(action.changes.demoOutcome.synthetic, true);
        assert.equal(action.changes.demoOutcome.status, 'request_recorded');
        assert.deepEqual(Object.keys(action.changes), ['demoOutcome']);
      }
    }
  }
});

test('demos reject real phone, SMS, transfer, alert and calendar connections at the profile boundary', () => {
  for (const values of [{phoneNumber:'+447700900123'}, {smsEnabled:true}, {ownerAlertNumber:'+447700900123'}, {escalationPhone:'+447700900123'}, {bookingEnabled:true,bookingCalendarId:'calendar'}, {approvedBookingEnabled:true}])
    assert.throws(() => validateProfile({...defaultProfile(),demoDataset:'vodafone',...values}), /Enterprise demos/);
  assert.throws(() => validateProfile({...defaultProfile(),demoDataset:'not_a_dataset'}), /demoDataset/);
  assert.equal(validateProfile(defaultProfile()).demoDataset, '');
});

test('demo agents have only fictional tools and cannot inherit live workflow instructions or destinations', () => {
  const profile = {...defaultProfile(),demoDataset:'vodafone',bookingEnabled:true,approvedBookingEnabled:true,smsEnabled:true,escalationPhone:'+447700900123'};
  assert.deepEqual(buildTools(profile, 'https://switchboard.example/api/webhooks/retell').map(tool=>tool.name), ['end_call','lookup_demo_customer','complete_demo_action']);
  assert.deepEqual(buildTools(profile, null).map(tool=>tool.name), ['end_call']);
  const prompt = buildPrompt(profile, {automaticTestNumber:'+447700900999'});
  assert.match(prompt, /not identity verification/);
  assert.match(prompt, /simulated_completed/);
  assert.doesNotMatch(prompt, /447700900/);
  assert.match(buildGreeting(profile), /independent Vodafone demo/);
});

test('demo preparation requires a public HTTPS tool address', async () => {
  const provider = new RetellProvider({apiKey:'test',fetchImpl:async()=>{throw new Error('Network must not run');}});
  await assert.rejects(provider.prepare({...defaultProfile(),demoDataset:'vodafone'}), /Public HTTPS/);
});

test('brand knowledge fits approval limits and the provider snapshot contains no synthetic customer directory', t => {
  const { store, vf, ba } = setup(t), brain = new Brain(store);
  for (let line of [vf, ba]) {
    const notes = JSON.parse(readFileSync(new URL(`../examples/brains/${line.demoDataset}.json`, import.meta.url)));
    for (const entry of notes) line = brain.save(line.id, undefined, {...entry,lineRevision:line.revision}).line;
    const snapshot = brain.snapshot(line.id);
    assert.equal(notes.length, 28);
    assert.equal(snapshot.entries.length, line.demoDataset === 'vodafone' ? 26 : 27);
    assert.ok(snapshot.entries.reduce((n,e)=>n+e.content.length,0) < 64000);
    assert.doesNotMatch(JSON.stringify(snapshot), /example\.invalid|Alex Demo|ACTION-01/);
  }
});

test('exact lookup returns one customer and stable action tokens, without evaluation answers or other records', t => {
  const { demo, call } = setup(t);
  const result = demo.lookup(call, {customerId:'VF-DEMO-0002'});
  assert.equal(result.customer.id, 'VF-DEMO-0002');
  assert.equal(result.customer.scenario, undefined);
  assert.equal(result.customer.availableActions, undefined);
  assert.doesNotMatch(JSON.stringify(result), /VF-DEMO-0001|BA-DEMO/);
  assert.deepEqual(demo.lookup(call, {customerId:'VF-DEMO-0002'}), result);
});

test('unknown, cross-company, bulk, real and additional lookup arguments are rejected', t => {
  const { demo, call } = setup(t);
  for (const args of [{customerId:'BA-DEMO-0001'},{customerId:'VF-DEMO-*'},{customerId:['VF-DEMO-0001']},{customerId:'real-account'},{customerId:'VF-DEMO-0001',brand:'vodafone'}]) assert.throws(()=>demo.lookup(call,args), error=>error.status===400);
  assert.throws(()=>demo.lookup(call,{customerId:'VF-DEMO-9999'}), error=>error.status===404);
  demo.lookup(call,{customerId:'VF-DEMO-0001'});
  assert.throws(()=>demo.lookup(call,{customerId:'VF-DEMO-0002'}), error=>error.status===409);
});

test('only an ongoing browser call for a prepared demo agent can access the dataset', t => {
  const { demo, call, store } = setup(t);
  const normal = store.create(); store.setPrepared(normal.id,{agentId:'normal',version:0,revision:normal.revision});
  for (const extra of [{call_type:'phone_call'},{call_status:'ended'},{call_id:''},{call_id:'x'.repeat(201)},{agent_id:'missing'},{agent_id:'normal'}])
    assert.throws(()=>demo.lookup({...call,...extra},{customerId:'VF-DEMO-0001'}));
});

test('confirmation and an action token belonging to the same agent and call are required', t => {
  const { demo, call } = setup(t);
  const token = demo.lookup(call,{customerId:'VF-DEMO-0001'}).availableActions[0].actionToken;
  for (const args of [{actionToken:token,confirmed:false},{actionToken:token,confirmed:'true'},{actionToken:token,confirmed:true,action:'refund'},{actionToken:randomUUID(),confirmed:true}]) assert.throws(()=>demo.complete(call,args));
  assert.throws(()=>demo.complete({...call,call_id:'different'},{actionToken:token,confirmed:true}),error=>error.status===403);
  const other={...call,agent_id:'ba-agent'}; demo.lookup(other,{customerId:'BA-DEMO-0001'});
  assert.throws(()=>demo.complete(other,{actionToken:token,confirmed:true}),error=>error.status===403);
});

test('completion creates a durable idempotent session receipt and never mutates the source records', t => {
  const { demo, call, store, vf, ba } = setup(t);
  const before = JSON.stringify(demoDataset('vodafone').customers.get('VF-DEMO-0002'));
  const token = demo.lookup(call,{customerId:'VF-DEMO-0002'}).availableActions[0].actionToken;
  const args={actionToken:token,confirmed:true};
  const receipt=demo.complete(call,args);
  assert.equal(receipt.status,'simulated_completed');
  assert.deepEqual(new EnterpriseDemo(store).complete(call,args),receipt);
  assert.equal(demo.lookup(call,{customerId:'VF-DEMO-0002'}).completedActions.length,1);
  assert.equal(demo.overview(vf.id).recentReceipts.length,1);
  assert.equal(demo.overview(ba.id).recentReceipts.length,0);
  assert.equal(JSON.stringify(demoDataset('vodafone').customers.get('VF-DEMO-0002')),before);
});

test('the same fictional customer in a new call starts with a fresh practice session', t => {
  const { demo, call }=setup(t);
  const first=demo.lookup(call,{customerId:'VF-DEMO-0001'});
  demo.complete(call,{actionToken:first.availableActions[0].actionToken,confirmed:true});
  const second=demo.lookup({...call,call_id:'next-call'},{customerId:'VF-DEMO-0001'});
  assert.equal(second.completedActions.length,0);
  assert.notEqual(first.availableActions[0].actionToken,second.availableActions[0].actionToken);
});

test('saved dataset changes do not change an already prepared agent’s company', t => {
  const { store, demo, call, vf }=setup(t);
  store.update(vf.id,{revision:vf.revision,demoDataset:'british_airways'});
  assert.equal(demo.lookup(call,{customerId:'VF-DEMO-0001'}).customer.id,'VF-DEMO-0001');
});

test('operator overview exposes guided scenarios and exact customer lookup but no action tokens', t => {
  const { demo, vf, ba }=setup(t);
  const data=demo.overview(vf.id,'VF-DEMO-0500');
  assert.equal(data.customerCount,500); assert.equal(data.scenarios.length,8); assert.equal(data.counts.invoices,1500);
  assert.equal(demo.overview(ba.id).counts.bookings,1000);
  assert.doesNotMatch(JSON.stringify(data),/actionToken/);
  assert.throws(()=>demo.overview(vf.id,'BA-DEMO-0001'),error=>error.status===404);
});

test('HTTP demo reads require operator login and signed tools enforce prepared call scope', async t => {
  const key='synthetic-provider-key',password='synthetic-admin-password';
  const store=new Store(':memory:',{seed:false});
  const vf=store.create({demoDataset:'vodafone'});store.setPrepared(vf.id,{agentId:'vf-http',revision:vf.revision,version:0});
  const app=createApp({store,env:{HOST:'127.0.0.1',RETELL_API_KEY:key,ADMIN_PASSWORD:password}});
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  t.after(async()=>{await Promise.all([app.sms.stop(),app.ownerAlerts.stop(),app.handoffNotes.stop()]);app.server.closeAllConnections();await new Promise(resolve=>app.server.close(resolve));store.close();});
  const origin=`http://127.0.0.1:${app.server.address().port}`;
  assert.equal((await fetch(`${origin}/api/lines/${vf.id}/demo`)).status,401);
  const login=await fetch(`${origin}/api/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password})});
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const overview=await fetch(`${origin}/api/lines/${vf.id}/demo`,{headers:{Cookie:cookie}});
  assert.equal(overview.status,200);assert.equal((await overview.json()).customerCount,500);
  const call={call_id:'http-call',agent_id:'vf-http',call_type:'web_call',call_status:'ongoing'};
  const input={name:'lookup_demo_customer',call,args:{customerId:'VF-DEMO-0001'}};
  async function signed(path,value,valid=true){const raw=JSON.stringify(value),stamp=Date.now();const digest=createHmac('sha256',key).update(raw+stamp).digest('hex');return fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json','x-retell-signature':valid?`v=${stamp},d=${digest}`:'bad'},body:raw});}
  assert.equal((await signed('/api/tools/demo/lookup',input,false)).status,401);
  assert.equal((await signed('/api/tools/demo/lookup',{...input,name:'another_tool'})).status,400);
  assert.equal((await signed('/api/tools/demo/lookup',{...input,call:{...call,call_type:'phone_call'}})).status,400);
  const lookup=await signed('/api/tools/demo/lookup',input);assert.equal(lookup.status,200);
  const token=(await lookup.json()).availableActions[0].actionToken;
  const completed=await signed('/api/tools/demo/complete',{name:'complete_demo_action',call,args:{actionToken:token,confirmed:true}});
  assert.equal(completed.status,200);assert.equal((await completed.json()).status,'simulated_completed');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM demo_sessions').get().n,1);
});
