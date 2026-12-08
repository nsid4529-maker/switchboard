import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Operations } from '../src/operations.mjs';

function fixture(t) {
  const store = new Store(':memory:', {seed:false}), line = store.create({}, 'company-a'), other = store.create({}, 'company-b');
  let clock = Date.parse('2026-11-26T12:00:00Z');
  const operations = new Operations({store, now:() => clock});
  t.after(() => store.close());
  return {store, line, other, operations, tick:(ms = 1000) => clock += ms};
}

test('deduplicates redelivery, audits review, and reopens only for a new failure', t => {
  const {operations:o, line, tick} = fixture(t);
  const input = {code:'calendar_uncertain', operationId:'booking-1'};
  const first = o.recordFailure(line.id, input);
  assert.equal(o.recordFailure(line.id, input).occurrences, 1);
  const acknowledged = o.update(line.id, first.id, {version:1, status:'acknowledged'}, 'account-1');
  assert.equal(acknowledged.status, 'acknowledged');
  assert.throws(() => o.update(line.id, first.id, {version:1, status:'resolved'}), {status:409});
  const resolved = o.update(line.id, first.id, {version:2, status:'resolved'}, 'account-1');
  assert.equal(o.list(line.id).length, 0);
  assert.equal(o.recordFailure(line.id, input).status, 'resolved');
  tick();
  const reopened = o.recordFailure(line.id, {...input, operationId:'booking-2'});
  assert.equal(reopened.id, resolved.id);
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.occurrences, 2);
  assert.equal(reopened.version, 4);
  assert.deepEqual(o.history(line.id, first.id).map(event => event.action), ['failure','acknowledged','resolved','reopened']);
});

test('line scopes reject cross-company alert IDs and call associations', t => {
  const {operations:o, store, line, other} = fixture(t);
  store.db.prepare('INSERT INTO calls(id,line_id,rank,value) VALUES(?,?,?,?)').run('other-call', other.id, 1, '{}');
  const first = o.recordFailure(line.id, {code:'crm_failed', operationId:'write-1'});
  assert.equal(o.list(other.id).length, 0);
  for (const action of [() => o.get(other.id, first.id), () => o.history(other.id, first.id),
    () => o.update(other.id, first.id, {version:1, status:'resolved'}),
    () => o.recordFailure(line.id, {code:'call_failed', operationId:'failure-1', callId:'other-call'})])
    assert.throws(action, {status:404});
  assert.equal(o.get(line.id, first.id).version, 1);
  assert.throws(() => o.recordFailure(line.id, {code:'__proto__', operationId:'bad'}), {status:400});
});

test('does not persist arbitrary provider errors, operation tokens or customer data', t => {
  const {operations:o, store, line} = fixture(t);
  const secret = 'Bearer SECRET phone +447700900001 email person@example.test';
  const alert = o.recordFailure(line.id, {code:'crm_uncertain', operationId:secret, error:new Error(secret), message:secret, customer:secret});
  assert.equal(JSON.stringify(alert).includes(secret), false);
  for (const table of ['operation_alerts','operation_failures','operation_observations','operation_alert_audit'])
    assert.equal(JSON.stringify(store.db.prepare(`SELECT * FROM ${table}`).all()).includes(secret), false);
  assert.throws(() => o.update(line.id, alert.id, {version:1, status:'resolved'}, secret), {status:400});
});

test('status distinguishes setup from observed success and unresolved failures', t => {
  const {operations:o, line, tick} = fixture(t);
  const state = config => Object.fromEntries(o.status(line.id, config).map(row => [row.component,row.state]));
  assert.equal(state().calendar, 'unknown');
  assert.equal(state({calendar:{configured:false}}).calendar, 'unconfigured');
  assert.equal(state({calendar:{configured:true, connected:false}}).calendar, 'disconnected');
  o.recordSuccess(line.id, 'calendar');
  assert.equal(state().calendar, 'observed_ok');
  tick(16 * 60000);
  assert.equal(state().calendar, 'unknown');
  const failed = o.recordFailure(line.id, {code:'calendar_uncertain', operationId:'uncertain-1'});
  tick(); o.recordSuccess(line.id, 'calendar');
  assert.equal(state().calendar, 'attention');
  o.update(line.id, failed.id, {version:1, status:'acknowledged'});
  assert.equal(state().calendar, 'attention');
  o.update(line.id, failed.id, {version:2, status:'resolved'});
  assert.equal(state().calendar, 'observed_ok');
  assert.equal(state({calendar:{configured:false}}).calendar, 'unconfigured');
  assert.throws(() => o.recordSuccess(line.id, 'invented'), {status:400});
});

test('outbox failures are scoped, durable and deduplicated without exposing text contents', t => {
  const {operations:o, store, line, other} = fixture(t);
  store.db.exec('CREATE TABLE sms_outbox (call_id TEXT PRIMARY KEY,status TEXT,value TEXT)');
  for (const [id, lineId, status] of [['own',line.id,'failed'],['other',other.id,'unknown'],['skip',line.id,'skipped'],['pending',line.id,'pending']]) {
    store.db.prepare('INSERT INTO calls(id,line_id,rank,value) VALUES(?,?,?,?)').run(id, lineId, 1, '{}');
    store.db.prepare('INSERT INTO sms_outbox VALUES(?,?,?)').run(id, status, JSON.stringify({to:'+447700900001',body:'Private text',reason:'Private error',updatedAt:'2026-11-26T11:00:00Z'}));
  }
  const rows = o.refreshOutboxes(line.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code, 'sms_failed');
  assert.equal(rows[0].callId, 'own');
  assert.equal(rows[0].lastSeenAt, '2026-11-26T11:00:00.000Z');
  assert.equal(o.refreshOutboxes(line.id)[0].occurrences, 1);
  assert.equal(JSON.stringify(rows).includes('Private'), false);
  assert.equal(o.list(other.id).length, 0);
  assert.equal(o.refreshOutboxes(other.id)[0].code, 'sms_uncertain');
  const old = o.list(line.id)[0]; o.update(line.id, old.id, {version:old.version,status:'resolved'});
  assert.equal(o.refreshOutboxes(line.id).length, 0);
  store.db.prepare("UPDATE sms_outbox SET status='delivered' WHERE call_id='own'").run();
  o.refreshOutboxes(line.id);
  assert.equal(o.status(line.id).find(row => row.component === 'sms').state, 'unknown');
});

test('discovering an old failure preserves its actual time and the latest call association', t => {
  const {operations:o, store, line} = fixture(t);
  for (const id of ['recent-call','old-call']) store.db.prepare('INSERT INTO calls(id,line_id,rank,value) VALUES(?,?,?,?)').run(id,line.id,1,'{}');
  o.recordSuccess(line.id, 'sms');
  o.recordFailure(line.id, {code:'sms_failed',operationId:'recent',callId:'recent-call',observedAt:'2026-11-26T11:59:00Z'});
  const alert = o.recordFailure(line.id, {code:'sms_failed',operationId:'old',callId:'old-call',observedAt:'2026-10-26T12:00:00Z'});
  assert.equal(alert.lastSeenAt, '2026-11-26T11:59:00.000Z');
  assert.equal(alert.firstSeenAt, '2026-10-26T12:00:00.000Z');
  assert.equal(alert.callId, 'recent-call');
  assert.equal(alert.occurrences, 2);
  o.update(line.id,alert.id,{version:alert.version,status:'resolved'});
  assert.equal(o.status(line.id).find(row => row.component === 'sms').state, 'observed_ok');
  assert.throws(() => o.recordFailure(line.id,{code:'sms_failed',operationId:'future',observedAt:'2099-01-01T00:00:00Z'}),{status:400});
});

test('alerts, audit and replay keys survive a real database restart', t => {
  const directory = mkdtempSync(join(tmpdir(), 'switchboard-operations-')), path = join(directory, 'test.sqlite');
  t.after(() => rmSync(directory, {recursive:true,force:true}));
  let store = new Store(path, {seed:false});
  const line = store.create({}), input = {code:'routing_uncertain',operationId:'route-1'};
  let operations = new Operations({store});
  const alert = operations.recordFailure(line.id, input);
  operations.update(line.id, alert.id, {version:1,status:'acknowledged'}, 'owner-1');
  store.close();
  store = new Store(path, {seed:false});
  try {
    operations = new Operations({store});
    assert.equal(operations.recordFailure(line.id, input).status, 'acknowledged');
    assert.equal(operations.list(line.id)[0].occurrences, 1);
    assert.equal(operations.history(line.id, alert.id).length, 2);
  } finally { store.close(); }
});

test('email alerts cover missed and uncertain sends, including orphan requests, without claiming delivery',t=>{
  const {store,line,other,operations:o}=fixture(t);
  store.db.exec('CREATE TABLE email_outbox (call_id TEXT PRIMARY KEY,line_id TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,value TEXT NOT NULL)');
  const insert=(id,lineId,status)=>store.db.prepare('INSERT INTO email_outbox VALUES(?,?,?,?,?)').run(id,lineId,status,0,JSON.stringify({to:'private@example.com',body:'Private message',updatedAt:'2026-11-26T11:59:00Z'}));
  store.db.prepare('INSERT INTO calls VALUES(?,?,?,?)').run('linked',line.id,3,'{}');
  store.db.prepare('INSERT INTO calls VALUES(?,?,?,?)').run('other-call',other.id,3,'{}');
  insert('linked',line.id,'unknown');insert('missing-webhook',line.id,'failed');insert('skipped',line.id,'skipped');
  insert('other-call',line.id,'failed');insert('accepted',line.id,'accepted');insert('cancelled',line.id,'cancelled');insert('demo',line.id,'simulated');
  const alerts=o.refreshOutboxes(line.id);
  assert.equal(alerts.length,2);
  assert.equal(alerts.find(a=>a.code==='email_failed').occurrences,2);
  assert.equal(alerts.find(a=>a.code==='email_uncertain').callId,'linked');
  assert.equal(JSON.stringify(alerts).includes('Private'),false);assert.equal(JSON.stringify(alerts).includes('private@example.com'),false);
  assert.equal(o.status(line.id).find(c=>c.component==='email').state,'attention');
  assert.deepEqual(o.refreshOutboxes(other.id),[]);
  for(const a of alerts)o.update(line.id,a.id,{version:a.version,status:'resolved'});
  assert.deepEqual(o.refreshOutboxes(line.id),[]);
  assert.equal(o.status(line.id).find(c=>c.component==='email').state,'unknown');
  store.db.prepare("UPDATE email_outbox SET value=? WHERE call_id='accepted'").run(JSON.stringify({updatedAt:'2026-11-26T12:00:00Z'}));
  o.refreshOutboxes(line.id);
  assert.equal(o.status(line.id).find(c=>c.component==='email').state,'observed_ok');
});
