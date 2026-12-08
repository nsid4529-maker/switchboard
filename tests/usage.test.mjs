import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {mergeCallUsage} from '../src/usage.mjs';

function fixture(t) {
  const store=new Store(':memory:',{seed:false});t.after(()=>store.close());
  const a=store.create({businessName:'Alpha'},'company-a'),a2=store.create({businessName:'Alpha second line'},'company-a'),b=store.create({businessName:'Bravo'},'company-b');
  for(const [line,agentId] of [[a,'agent-a'],[a2,'agent-a2'],[b,'agent-b']]) store.setPrepared(line.id,{agentId,revision:line.revision,version:0});
  const event=(call={},kind='call_analyzed')=>({event:kind,call:{call_id:'call-a',agent_id:'agent-a',call_type:'phone_call',...call}});
  return {store,a,a2,b,event};
}

test('provider usage preserves fractional US cents and zero while invalid or absent amounts stay unknown',()=>{
  assert.deepEqual(mergeCallUsage(null,{duration_ms:60500,call_cost:{combined_cost:3.44}}),{durationMs:60500,retellCostUsdCents:3.44});
  assert.deepEqual(mergeCallUsage(null,{call_duration_ms:0,call_cost:{combined_cost:0}}),{durationMs:0,retellCostUsdCents:0});
  assert.equal(mergeCallUsage(null,{duration_ms:20,call_duration_ms:99}).durationMs,20);
  for(const value of [null,undefined,'0',false,-1,Infinity,NaN,Number.MAX_VALUE]) {
    assert.deepEqual(mergeCallUsage(null,{duration_ms:value,call_cost:{combined_cost:value}}),{durationMs:null,retellCostUsdCents:null});
  }
  assert.equal(mergeCallUsage(null,{duration_ms:0.5}).durationMs,null);
});

test('late and duplicate webhook usage fills gaps once without regressing analysis or known costs',t=>{
  const {store,a,event}=fixture(t);
  store.recordCall(event({duration_ms:0,call_cost:{combined_cost:0}},'call_started'));
  assert.deepEqual(store.calls(a.id)[0].usage,{durationMs:null,retellCostUsdCents:null},'started events are not final usage');
  store.recordCall(event({duration_ms:60000,call_analysis:{call_summary:'Final summary'}}));
  const enriched=store.recordCall(event({duration_ms:30000,call_cost:{combined_cost:3.44},transcript:'Older text'},'call_ended'));
  assert.equal(enriched.status,'analysed');assert.equal(enriched.summary,'Final summary');assert.equal(enriched.transcript,'');
  assert.deepEqual(enriched.usage,{durationMs:60000,retellCostUsdCents:3.44});
  store.recordCall(event({duration_ms:1,call_cost:{combined_cost:100}}));
  store.recordCall(event({duration_ms:1,call_cost:{combined_cost:100}},'call_started'));
  const summary=store.usage([a.id]);assert.equal(summary.totals.callCount,1);assert.equal(summary.totals.totalRetellCostUsdCents,3.44);
  assert.equal(summary.totals.totalDurationMs,60000);
});

test('higher-rank valid usage supersedes earlier usage and missing fields preserve previous values',t=>{
  const {store,a,event}=fixture(t);
  store.recordCall(event({duration_ms:40000,call_cost:{combined_cost:2}},'call_ended'));
  store.recordCall(event({call_cost:{combined_cost:2.5}}));
  assert.deepEqual(store.calls(a.id)[0].usage,{durationMs:40000,retellCostUsdCents:2.5});
  store.recordCall(event({call_id:'missing-at-analysis'},'call_analyzed'));
  store.recordCall(event({call_id:'missing-at-analysis',duration_ms:500,call_cost:{combined_cost:0}}));
  const usage=store.usage([a.id]);assert.equal(usage.totals.totalDurationMs,40500);assert.equal(usage.totals.totalRetellCostUsdCents,2.5);
});

test('usage covers every retained call, isolates selected lines, groups companies and reports incomplete totals',t=>{
  const {store,a,a2,b,event}=fixture(t);
  for(let i=0;i<105;i++) store.recordCall(event({call_id:'many-'+i,duration_ms:60000,call_cost:{combined_cost:1.25}}));
  store.recordCall(event({call_id:'browser',agent_id:'agent-a2',call_type:'web_call',duration_ms:0,call_cost:{combined_cost:0}}));
  store.recordCall(event({call_id:'unknown',agent_id:'agent-a2'}));
  store.recordCall(event({call_id:'private-bravo',agent_id:'agent-b',duration_ms:500,call_cost:{combined_cost:999}}));
  assert.equal(store.calls(a.id).length,100);
  const usage=store.usage([a.id,a.id,a2.id]);
  assert.equal(usage.scope,'all_retained_calls');assert.equal(usage.currency,'USD');assert.equal(usage.costUnit,'cents');
  assert.equal(usage.totals.callCount,107);assert.equal(usage.totals.phoneCalls,106);assert.equal(usage.totals.browserCalls,1);
  assert.equal(usage.totals.knownRetellCostUsdCents,131.25);assert.equal(usage.totals.unknownCostCalls,1);assert.equal(usage.totals.totalRetellCostUsdCents,null);
  assert.equal(usage.totals.knownDurationMs,6300000);assert.equal(usage.totals.unknownDurationCalls,1);assert.equal(usage.totals.totalDurationMs,null);
  assert.equal(usage.companies.length,1);assert.equal(usage.companies[0].companyId,'company-a');assert.equal(usage.companies[0].callCount,107);
  assert.equal(usage.lines.length,2);assert.ok(!JSON.stringify(usage).includes('company-b'));
  assert.equal(store.usage([b.id]).totals.totalRetellCostUsdCents,999);
  assert.equal(store.usage([]).totals.callCount,0);assert.throws(()=>store.usage(),/permitted/);
  store.db.prepare('DELETE FROM calls WHERE id=?').run('many-0');
  assert.equal(store.usage([a.id]).totals.callCount,104,'retention deletion removes usage with the call');
});

test('reused call IDs cannot move costs to another company, and old records have unknown usage',t=>{
  const {store,a,b,event}=fixture(t);
  const record=store.recordCall(event({duration_ms:10,call_cost:{combined_cost:1}}));
  assert.equal(store.recordCall(event({agent_id:'agent-b',call_cost:{combined_cost:900}})),null);
  assert.equal(store.usage([b.id]).totals.callCount,0);assert.equal(store.usage([a.id]).totals.totalRetellCostUsdCents,1);
  delete record.usage;store.db.prepare('UPDATE calls SET value=? WHERE id=?').run(JSON.stringify(record),record.id);
  const old=store.usage([a.id]);assert.equal(old.totals.unknownCostCalls,1);assert.equal(old.totals.totalRetellCostUsdCents,null);
});
