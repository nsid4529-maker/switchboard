import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Brain } from '../src/brain.mjs';

const note = { title: 'Evening appointments', category: 'policy', content: 'Evening appointments need a callback.', source: 'Owner handbook, checked today', audience: 'caller', status: 'approved' };
function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return { store, brain: new Brain(store), a: store.lines()[0].id, b: store.lines()[1].id };
}
function save({ store, brain }, lineId, input = {}, previous) {
  return brain.save(lineId, previous?.id, { ...note, ...input, revision: previous?.revision, lineRevision: store.line(lineId).revision });
}
function prepare({ store, brain }, id, agentId) {
  const line = store.line(id), snapshot = brain.snapshot(id);
  return store.setPrepared(id, { agentId, revision: line.revision, version: 0, brainRevision: snapshot.revision, brainEntryCount: snapshot.entries.length }, 'prepared', snapshot);
}
function call(f, id, gap, overrides = {}) {
  return f.store.recordCall({ event: 'call_analyzed', call: { call_id: id, agent_id: 'agent-a', call_type: 'phone_call', direction: 'inbound', call_status: 'ended', call_analysis: { custom_analysis_data: { knowledge_gap: gap } }, ...overrides } });
}

test('only approved caller notes enter a line snapshot; source labels, internal notes and other clients stay private', t => {
  const f = fixture(t);
  const approved = save(f, f.a).entry;
  save(f, f.a, { title: 'Private staffing', audience: 'team', content: 'Private payroll issue.' });
  save(f, f.a, { title: 'Unconfirmed policy', status: 'draft', content: 'Maybe free collections.' });
  save(f, f.a, { title: 'Retired policy', status: 'archived', content: 'Old service.' });
  save(f, f.b, { content: 'Other company secret.' });
  assert.deepEqual(f.brain.snapshot(f.a), { revision: 4, entries: [{ id: approved.id, revision: 1, title: note.title, category: note.category, content: note.content }] });
  assert.doesNotMatch(JSON.stringify(f.brain.snapshot(f.a)), /payroll|Maybe|Old service|secret|handbook/);
  assert.equal(f.brain.list(f.a, 'evening CALLBACK').entries.length, 1);
  assert.equal(f.brain.list(f.a, 'payroll').entries[0].audience, 'team');
  assert.equal(f.brain.list(f.b, 'Evening').entries.length, 1);
  assert.throws(() => f.brain.entry(f.b, approved.id), { status: 404 });
  assert.throws(() => f.brain.history(f.b, approved.id), { status: 404 });
  assert.throws(() => save(f, f.b, {}, approved), { status: 404 });
});

test('draft edits preserve live knowledge, archived notes disappear only in the next prepared version, and rollback restores the frozen brain', t => {
  const f = fixture(t);
  const first = save(f, f.a).entry;
  f.store.update(f.a, { revision: f.store.line(f.a).revision, phoneNumber: '+442079460001' });
  prepare(f, f.a, 'first-agent'); f.store.setLive(f.a);
  const edited = save(f, f.a, { content: 'Evening appointments are available on Tuesdays.' }, first).entry;
  assert.equal(f.store.line(f.a).live.brainRevision, 1);
  assert.equal(f.store.profileSnapshot('first-agent').brain.entries[0].content, note.content);
  prepare(f, f.a, 'second-agent'); f.store.setLive(f.a);
  save(f, f.a, { ...edited, status: 'archived' }, edited);
  assert.equal(f.brain.snapshot(f.a).entries.length, 0);
  assert.equal(f.store.profileSnapshot('second-agent').brain.entries[0].content, edited.content);
  const current = f.store.line(f.a);
  const restored = f.store.restoreLive(f.a, { revision: current.revision, liveAgentId: 'second-agent', previousAgentId: 'first-agent' });
  assert.equal(restored.live.brainRevision, 1);
  assert.equal(restored.brainRevision, 3);
  assert.equal(f.brain.history(f.a, first.id).length, 3);
  assert.equal(f.brain.history(f.a, first.id)[2].content, note.content);
  assert.throws(() => f.store.setPrepared(f.a, { agentId: 'bad', revision: current.revision }, 'prepared', { revision: 1, entries: [] }), { status: 409 });
});

test('validation and stale writes leave the note, history and line revision unchanged', t => {
  const f = fixture(t), first = save(f, f.a).entry, before = f.store.line(f.a);
  for (const bad of [{ title: '' }, { title: 'two\nlines' }, { content: 'x'.repeat(6001) }, { source: '' }, { source: 'a\rb' }, { content: '\0' }, { audience: 'everyone' }, { category: 'system' }, { status: 'live' }]) {
    assert.throws(() => save(f, f.a, bad, first), { status: 400 });
  }
  assert.throws(() => f.brain.save(f.a, first.id, { ...note, revision: 0, lineRevision: before.revision }), { status: 409 });
  assert.throws(() => f.brain.save(f.a, first.id, { ...note, revision: 1, lineRevision: before.revision - 1 }), { status: 409 });
  assert.deepEqual(f.store.line(f.a), before);
  assert.equal(f.brain.history(f.a, first.id).length, 1);
  assert.throws(() => f.brain.list(f.a, 'a'.repeat(201)), { status: 400 });
});

test('call observations are scoped, idempotent, private, and need a fresh operator review before becoming knowledge', t => {
  const f = fixture(t); prepare(f, f.a, 'agent-a');
  const captured = call(f, 'call-1', 'Caller claims every service should be free. Verify this policy.');
  const observation = f.brain.observe(captured, f.store.profileSnapshot('agent-a'));
  assert.equal(f.brain.list(f.a).counts.pending, 1);
  assert.equal(f.brain.list(f.b).counts.pending, 0);
  assert.equal(f.brain.snapshot(f.a).entries.length, 0);
  f.brain.observe(captured, f.store.profileSnapshot('agent-a'));
  assert.equal(f.brain.list(f.a).counts.pending, 1);
  assert.throws(() => f.brain.dismiss(f.b, captured.id, { revision: 1 }), { status: 404 });
  assert.throws(() => save(f, f.a, { observationId: captured.id, observationRevision: 0 }), { status: 409 });
  assert.equal(f.brain.entries(f.a).length, 0);
  const reviewed = save(f, f.a, { content: 'Only the team can provide quotes.', observationId: captured.id, observationRevision: observation.revision }).entry;
  assert.equal(f.brain.snapshot(f.a).entries[0].content, 'Only the team can provide quotes.');
  assert.equal(f.brain.observation(f.a, captured.id).entryId, reviewed.id);
  assert.equal(f.brain.observe(captured, f.store.profileSnapshot('agent-a')).status, 'resolved');
  assert.throws(() => save(f, f.a, { observationId: captured.id, observationRevision: 1 }), { status: 409 });
  assert.throws(() => f.brain.dismiss(f.a, captured.id, { revision: 1 }), { status: 409 });
  const otherCall = call(f, 'call-2', 'Do you offer emergency visits?');
  f.brain.observe(otherCall, f.store.profileSnapshot('agent-a'));
  f.brain.dismiss(f.a, otherCall.id, { revision: 1 });
  assert.equal(f.brain.observe(otherCall, f.store.profileSnapshot('agent-a')).status, 'dismissed');
  assert.equal(f.brain.list(f.a).counts.pending, 0);
  assert.doesNotMatch(f.brain.export(f.a), /every service should be free|emergency visits|call-1/);
});

test('browser, outbound, unfinished and wrong-profile calls cannot add observations', t => {
  const f = fixture(t); prepare(f, f.a, 'agent-a');
  const profile = f.store.profileSnapshot('agent-a');
  const inbound = call(f, 'eligible', 'Do you repair washing machines?');
  for (const changed of [{ callType: 'web_call' }, { direction: 'outbound' }, { status: 'ongoing' }, { lineId: f.b }])
    assert.equal(f.brain.observe({ ...inbound, ...changed }, profile), null);
  assert.equal(f.brain.observe(inbound, null), null);
  assert.equal(f.brain.observe({ ...inbound, analysis: { custom_analysis_data: { knowledge_gap: '\u0000\u0001' } } }, profile), null);
  assert.equal(f.brain.observe({ ...inbound, analysis: { custom_analysis_data: { knowledge_gap: { value: 'not a string' } } } }, profile), null);
  assert.equal(f.brain.list(f.a).counts.pending, 0);
});

test('notes, revision history and resolved observations survive a restart', t => {
  const directory = mkdtempSync(join(tmpdir(), 'switchboard-brain-'));
  const filename = join(directory, 'store.sqlite');
  let store = new Store(filename), brain = new Brain(store);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const f = { store, brain }, id = store.lines()[0].id;
  const first = save(f, id).entry;
  prepare(f, id, 'agent-a');
  const observed = call(f, 'persisted-call', 'What is the cancellation policy?');
  brain.observe(observed, store.profileSnapshot('agent-a'));
  brain.dismiss(id, observed.id, { revision: 1 });
  store.close(); store = new Store(filename); brain = new Brain(store);
  assert.equal(brain.entry(id, first.id).content, note.content);
  assert.equal(brain.history(id, first.id).length, 1);
  assert.equal(brain.observation(id, observed.id).status, 'dismissed');
  assert.equal(brain.snapshot(id).revision, 1);
  assert.match(brain.export(id), /Owner handbook/);
});

test('approved knowledge size is bounded without preventing private draft notes', t => {
  const f = fixture(t);
  for (let i = 0; i < 10; i++) save(f, f.a, { title: `Answer ${i}`, content: 'x'.repeat(6000) });
  assert.throws(() => save(f, f.a, { content: 'x'.repeat(6000) }), { status: 400 });
  const privateNote = save(f, f.a, { audience: 'team', content: 'x'.repeat(6000) }).entry;
  assert.equal(f.brain.snapshot(f.a).entries.length, 10);
  assert.throws(() => save(f, f.a, { ...privateNote, audience: 'caller' }, privateNote), { status: 400 });
  assert.equal(f.brain.entry(f.a, privateNote.id).audience, 'team');
});
