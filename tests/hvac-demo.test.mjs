import test from 'node:test';
import assert from 'node:assert/strict';
import {runHvacDemo} from '../scripts/hvac-demo.mjs';

test('five-minute local-workspace HVAC flow resets and passes twice without live providers',async t=>{
  const network=t.mock.method(globalThis,'fetch',()=>{throw Error('The isolated HVAC rehearsal must not contact external services');});
  const first=await runHvacDemo(),second=await runHvacDemo();
  for(const result of [first,second]) {
    assert.equal(result.result,'PASS');
    assert.deepEqual(result.after,{...result.before,preference:'Email'});
    assert.equal(result.email.status,'simulated');
    assert.equal(result.checks.duplicateBookingEvents,1);
    assert.equal(result.checks.duplicateWebhookEmails,1);
  }
  assert.equal(network.mock.callCount(),0,'No real network requests are needed');
  assert.notEqual(first.appointment.eventId,second.appointment.eventId,'Fresh isolated stores generate independent event receipts');
});
