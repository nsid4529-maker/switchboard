import { randomUUID } from 'node:crypto';
import { AppError } from './validation.mjs';

const categories = ['profile', 'fact', 'policy', 'procedure', 'preference', 'decision'];
const readable = entry => entry.status === 'approved' && entry.audience === 'caller';

function text(input, key, max, required = true) {
  const value = input[key];
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) ||
      (key !== 'content' && /[\r\n]/.test(value)) || (required && !value.trim()))
    throw new AppError(400, `Invalid brain ${key}.`);
  return value.trim();
}

export class Brain {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS brain_entries (id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES lines(id), value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS brain_entries_line ON brain_entries(line_id);
      CREATE TABLE IF NOT EXISTS brain_history (id INTEGER PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES brain_entries(id), line_id TEXT NOT NULL REFERENCES lines(id), value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS brain_history_entry ON brain_history(entry_id);
      CREATE TABLE IF NOT EXISTS brain_observations (call_id TEXT PRIMARY KEY REFERENCES calls(id), line_id TEXT NOT NULL REFERENCES lines(id), value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS brain_observations_line ON brain_observations(line_id);
    `);
  }
  entries(lineId) {
    this.store.line(lineId);
    return this.db.prepare('SELECT value FROM brain_entries WHERE line_id=? ORDER BY rowid DESC').all(lineId).map(row => JSON.parse(row.value));
  }
  entry(lineId, id) {
    this.store.line(lineId);
    const row = this.db.prepare('SELECT value FROM brain_entries WHERE line_id=? AND id=?').get(lineId, id);
    if (!row) throw new AppError(404, 'Brain note not found for this line.');
    return JSON.parse(row.value);
  }
  observation(lineId, callId) {
    this.store.line(lineId);
    const row = this.db.prepare('SELECT value FROM brain_observations WHERE line_id=? AND call_id=?').get(lineId, callId);
    if (!row) throw new AppError(404, 'Observation not found for this line.');
    return JSON.parse(row.value);
  }
  list(lineId, query = '') {
    if (typeof query !== 'string' || query.length > 200) throw new AppError(400, 'Search with up to 200 characters.');
    const line = this.store.line(lineId), entries = this.entries(lineId);
    const pending = Number(this.db.prepare("SELECT count(*) AS count FROM brain_observations WHERE line_id=? AND json_extract(value,'$.status')='pending'").get(lineId).count);
    // shortcut: show the newest 100 pending observations; add pagination before high-volume use.
    const observations = this.db.prepare("SELECT value FROM brain_observations WHERE line_id=? AND json_extract(value,'$.status')='pending' ORDER BY rowid DESC LIMIT 100").all(lineId).map(row => JSON.parse(row.value));
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return { revision: line.brainRevision || 0, liveRevision: line.live?.brainRevision || 0,
      entries: entries.filter(entry => terms.every(term => `${entry.title} ${entry.content} ${entry.source} ${entry.category}`.toLocaleLowerCase().includes(term))), observations,
      counts: { entries: entries.length, pending, approvedForCallers: entries.filter(readable).length }, observationsTruncated: pending > observations.length };
  }
  snapshot(lineId) {
    const line = this.store.line(lineId);
    // Source labels and review context may be internal. Only the explicitly approved answer crosses into the voice provider.
    return { revision: line.brainRevision || 0, entries: this.entries(lineId).filter(readable).map(({ id, revision, title, category, content }) => ({ id, revision, title, category, content })) };
  }
  save(lineId, id, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError(400, 'Send a brain note.');
    const values = { title: text(input, 'title', 120), content: text(input, 'content', 6000), source: text(input, 'source', 300), category: input.category, audience: input.audience, status: input.status };
    if (!categories.includes(values.category) || !['caller', 'team'].includes(values.audience) || !['draft', 'approved', 'archived'].includes(values.status))
      throw new AppError(400, 'Choose a valid category, audience and approval status.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const line = this.store.line(lineId);
      this.store.checkRevision(line, input.lineRevision);
      const previous = id ? this.entry(lineId, id) : null;
      if (previous && previous.revision !== input.revision) throw new AppError(409, 'This brain note changed. Reload before saving.');
      const entries = this.entries(lineId);
      if (!previous && entries.length >= 200) throw new AppError(400, 'This prototype supports 200 brain notes per line, including archived notes.');
      if (readable(values) && entries.filter(entry => entry.id !== id && readable(entry)).reduce((total, entry) => total + entry.content.length, values.content.length) > 64000)
        throw new AppError(400, 'Keep approved caller knowledge within 64,000 characters per line.');
      let observation;
      if (input.observationId !== undefined) {
        if (previous || typeof input.observationId !== 'string') throw new AppError(400, 'Review an observation into a new note.');
        observation = this.observation(lineId, input.observationId);
        if (observation.status !== 'pending' || observation.revision !== input.observationRevision) throw new AppError(409, 'This observation was already reviewed. Reload the brain.');
      }
      const now = new Date().toISOString();
      const entry = { ...values, id: previous?.id || randomUUID(), lineId, revision: (previous?.revision || 0) + 1,
        createdAt: previous?.createdAt || now, updatedAt: now, ...(previous?.observationId || observation ? { observationId: previous?.observationId || observation.callId } : {}) };
      this.db.prepare('INSERT INTO brain_entries(id,line_id,value) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(entry.id, lineId, JSON.stringify(entry));
      this.db.prepare('INSERT INTO brain_history(entry_id,line_id,value) VALUES(?,?,?)').run(entry.id, lineId, JSON.stringify({ ...entry, actor: 'workspace_operator' }));
      if (observation) this.db.prepare('UPDATE brain_observations SET value=? WHERE call_id=? AND line_id=?')
        .run(JSON.stringify({ ...observation, revision: observation.revision + 1, status: 'resolved', reviewedAt: now, entryId: entry.id }), observation.callId, lineId);
      const updatedLine = this.store.write({ ...line, brainRevision: (line.brainRevision || 0) + 1, revision: line.revision + 1, updatedAt: now });
      this.db.exec('COMMIT');
      return { entry, line: updatedLine };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  history(lineId, id) {
    this.entry(lineId, id);
    return this.db.prepare('SELECT value FROM brain_history WHERE line_id=? AND entry_id=? ORDER BY id DESC LIMIT 50').all(lineId, id).map(row => JSON.parse(row.value));
  }
  observe(call, profile) {
    if (!call || call.callType !== 'phone_call' || call.direction !== 'inbound' || call.status !== 'analysed' || profile?.id !== call.lineId) return null;
    const gap = call.analysis?.custom_analysis_data?.knowledge_gap;
    if (typeof gap !== 'string' || !gap.trim()) return null;
    const observation = { callId: call.id, lineId: call.lineId, revision: 1, status: 'pending',
      content: gap.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, 2000), createdAt: new Date().toISOString() };
    if (!observation.content) return null;
    this.db.prepare('INSERT OR IGNORE INTO brain_observations(call_id,line_id,value) VALUES(?,?,?)').run(call.id, call.lineId, JSON.stringify(observation));
    return this.observation(call.lineId, call.id);
  }
  dismiss(lineId, callId, input) {
    const observation = this.observation(lineId, callId);
    if (observation.status !== 'pending' || observation.revision !== input?.revision) throw new AppError(409, 'This observation was already reviewed. Reload the brain.');
    const updated = { ...observation, revision: observation.revision + 1, status: 'dismissed', reviewedAt: new Date().toISOString() };
    this.db.prepare('UPDATE brain_observations SET value=? WHERE call_id=? AND line_id=?').run(JSON.stringify(updated), callId, lineId);
    return updated;
  }
  export(lineId) {
    const line = this.store.line(lineId);
    const notes = this.entries(lineId).map(entry => `## ${entry.title}\n\nCategory: ${entry.category} | Audience: ${entry.audience} | Status: ${entry.status}\nNote: ${entry.id} | Revision: ${entry.revision} | Updated: ${entry.updatedAt}\nSource: ${entry.source}\n\n${entry.content}\n`);
    return `# ${line.businessName} — client brain\n\nPrivate workspace export for line ${line.name}. Brain revision ${line.brainRevision || 0}.\nIncludes team-only and draft notes. Keep this file private. Call observations and revision history are excluded.\n\n${notes.join('\n')}`;
  }
}
