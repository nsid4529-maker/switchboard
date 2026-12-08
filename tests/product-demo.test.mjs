import test from 'node:test';
import assert from 'node:assert/strict';
import {runProductDemo} from '../scripts/product-demo.mjs';
import {products} from '../src/products.mjs';

test('all three product workflows complete twice without external network access',async t=>{
  const network=t.mock.method(globalThis,'fetch',()=>{throw new Error('Product rehearsals must not contact real providers');});
  for(const product of products) {
    const first=await runProductDemo(product.id),second=await runProductDemo(product.id);
    assert.deepEqual(first,second,'Stable evidence from a fresh synthetic store on each run');
    assert.equal(first.result,'PASS');
    assert.deepEqual(first.intakeAnswers,product.sample.answers);
    assert.equal(first.checks.calendarEvents,1);
    assert.equal(first.checks.requests,1);
    assert.equal(first.checks.simulatedEmails,1);
    assert.equal(first.checks.customerRecordUnchanged,true);
    assert.equal(first.checks.callbackCompletedWithoutChangingBooking,true);
    assert.equal(first.checks.lateWebhookPreservesCompletion,true);
    assert.equal(first.email.status,'simulated');
    assert.equal(first.appointment.status,'confirmed');
    assert.equal(first.followUp.outcome,'reached');
  }
  assert.equal(network.mock.callCount(),0);
});

test('unknown product fails before creating a rehearsal',async()=>{
  await assert.rejects(runProductDemo('unrecognised'),/Choose surveying, removals or accounting/);
});
