import test from 'node:test';
import assert from 'node:assert/strict';
import {filterRequests,progressFor,scenarios} from '../src/site-demo.mjs';

test('walkthrough progress follows each scenario and clamps out-of-range playback',()=>{
  for(const key of Object.keys(scenarios)) {
    assert.deepEqual(progressFor(key,0),{complete:false,stepsDone:0,percent:0});
    assert.equal(progressFor(key,-4).stepsDone,0);
    assert.equal(progressFor(key,Infinity).percent,0);
    assert.equal(progressFor(key,1).complete,false);
    assert.deepEqual(progressFor(key,100),{complete:true,stepsDone:scenarios[key].steps.length,percent:100});
  }
  assert.throws(()=>progressFor('unknown',0));
});
test('example inbox filters have distinct outcomes and a genuine empty state',()=>{
  assert.equal(filterRequests('all').length,3);
  for(const key of ['appointment','callback','answered'])assert.equal(filterRequests(key).length,1);
  assert.deepEqual(filterRequests('overdue'),[]);
  assert.ok(filterRequests('all').every(row=>row.id.startsWith('DEMO-')));
});
