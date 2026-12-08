import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { AppError, defaultProfile, validateProfile, bookingDefaults, customerDefaults, emailDefaults } from './validation.mjs';
import { escalationDefaults, escalationForCall } from './escalation.mjs';
import { mergeCallUsage, summarizeUsage } from './usage.mjs';

// Extracted by post-call analysis; anything else (including old calls) is treated as unknown and kept for follow-up.
const outcomes = ['resolved', 'needs_callback', 'spam'];
export const callOutcome = value => typeof value === 'string' && outcomes.includes(value.trim().toLowerCase()) ? value.trim().toLowerCase() : '';
// Workflows whose intake genuinely needs a service location. Receptionist and callback lines do not.
const postcodeWorkflows = ['removals_enquiry', 'service_enquiry', 'installation_quote'];
// Older records labelled withheld telephone callers as browser tests.
const callerLabel = call => call.fromNumber === 'Browser test' && call.callType === 'phone_call' ? 'Withheld' : call.fromNumber;

export class Store {
  constructor(filename, { seed = true } = {}) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS lines (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS booking_agent_settings (agent_id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deployments (agent_id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES lines(id), revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES lines(id), rank INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS job_reviews (call_id TEXT PRIMARY KEY REFERENCES calls(id), value TEXT NOT NULL);
    `);
    if (seed && !this.lines().length) {
      this.create({ name: 'Client enquiries', businessName: 'Your business', workflow: 'receptionist' });
      this.create({ name: 'Appointments & callbacks', businessName: 'Your business', workflow: 'callback', tone: 'professional' });
    }
  }
  close() { this.db.close(); }
  lines() { return this.db.prepare('SELECT value FROM lines ORDER BY rowid').all().map(row => JSON.parse(row.value)); }
  line(id) {
    const row = this.db.prepare('SELECT value FROM lines WHERE id = ?').get(id);
    if (!row) throw new AppError(404, 'Phone line not found.');
    return JSON.parse(row.value);
  }
  write(line) {
    this.db.prepare('INSERT INTO lines(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(line.id, JSON.stringify(line));
    return line;
  }
  create(input = {}, companyId = null) {
    const settings = validateProfile({ ...defaultProfile(), ...input });
    const now = new Date().toISOString();
    return this.write({ ...settings, ...(companyId ? {companyId} : {}), id: randomUUID(), revision: 1, prepared: null, live: null, createdAt: now, updatedAt: now });
  }
  update(id, input) {
    const current = this.line(id);
    this.checkRevision(current, input.revision);
    const settings = validateProfile({ ...current, ...input });
    if (current.live && settings.phoneNumber !== current.live.phoneNumber)
      throw new AppError(409, 'This number is active. Create a separate profile for a different number.');
    if (settings.phoneNumber && this.lines().some(line => line.id !== id && (line.phoneNumber === settings.phoneNumber || line.live?.phoneNumber === settings.phoneNumber)))
      throw new AppError(409, 'That number is already used by another profile.');
    return this.write({ ...current, ...settings, revision: current.revision + 1, updatedAt: new Date().toISOString() });
  }
  checkRevision(line, revision) {
    if (line.revision !== revision) throw new AppError(409, 'Settings changed. Reload this line before continuing.');
  }
  setPrepared(id, prepared, field = 'prepared', brain = null) {
    if (!['prepared', 'testPrepared'].includes(field)) throw new Error('Invalid preparation target.');
    const line = this.line(id);
    this.checkRevision(line, prepared.revision);
    if (brain && brain.revision !== (line.brainRevision || 0)) throw new AppError(409, 'Client knowledge changed. Prepare the saved revision again.');
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT INTO deployments(agent_id,line_id,revision) VALUES(?,?,?)').run(prepared.agentId, id, prepared.revision);
      const snapshot = Object.fromEntries(['id', 'companyId', 'name', 'businessName', ...Object.keys(emailDefaults), ...Object.keys(customerDefaults), 'demoDataset', 'customerUpdatesEnabled', 'smsEnabled', 'ownerAlertNumber', 'escalationPhone', 'warmTransfer', 'timezone', 'workflow', 'workflowGoal', 'intakeFields', ...Object.keys(bookingDefaults), ...Object.keys(escalationDefaults)].map(key => [key, line[key] ?? bookingDefaults[key] ?? escalationDefaults[key]]));
      if (brain) snapshot.brain = brain;
      if (field === 'prepared' && prepared.customerConnectionId) snapshot.customerConnectionId = prepared.customerConnectionId;
      if (field === 'prepared' && prepared.customerConnectionId && Number.isInteger(prepared.customerConnectionWriteRevision)) snapshot.customerConnectionWriteRevision = prepared.customerConnectionWriteRevision;
      if (field === 'testPrepared') { snapshot.emailMode = 'disabled'; snapshot.customerRecordsEnabled = false; snapshot.customerCreateEnabled = false; snapshot.customerUpdatesEnabled = false; snapshot.bookingEnabled = false; snapshot.approvedBookingEnabled = false; snapshot.smsEnabled = false; snapshot.ownerAlertNumber = ''; snapshot.escalationPhone = ''; }
      this.db.prepare('INSERT INTO booking_agent_settings(agent_id,value) VALUES(?,?)').run(prepared.agentId, JSON.stringify(snapshot));
      // Older live records omitted the provider version; preserve it before replacing matching prepared metadata.
      const updated = this.write({ ...line, live: this.liveSnapshot(line) || line.live, [field]: prepared });
      this.db.exec('COMMIT');
      return updated;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  profileSnapshot(agentId) {
    const row = this.db.prepare('SELECT value FROM booking_agent_settings WHERE agent_id = ?').get(agentId);
    return row ? JSON.parse(row.value) : null;
  }
  bookingProfile(agentId) {
    const profile = this.profileSnapshot(agentId);
    if (!profile) throw new AppError(403, 'This agent has no approved booking configuration.');
    return profile;
  }
  liveSnapshot(line) {
    if (!line.live) return null;
    const live = line.prepared?.agentId === line.live.agentId ? { ...line.prepared, ...line.live } : line.live;
    return Number.isInteger(live.version) && live.version >= 0 ? live : null;
  }
  setLive(id) {
    const line = this.line(id);
    if (!line.prepared || line.prepared.revision !== line.revision) throw new AppError(409, 'Prepare the saved settings first.');
    const current = this.liveSnapshot(line);
    const changed = current?.agentId !== line.prepared.agentId || current?.version !== line.prepared.version;
    return this.write({ ...line, previousLive: changed ? current : line.previousLive ?? null,
      live: { ...line.prepared, phoneNumber: line.phoneNumber, activatedAt: new Date().toISOString() } });
  }
  rollbackTarget(id, { revision, liveAgentId, previousAgentId }) {
    const line = this.line(id);
    this.checkRevision(line, revision);
    const target = line.previousLive;
    if (!this.liveSnapshot(line) || !target || !Number.isInteger(target.version) || target.version < 0)
      throw new AppError(409, 'No verified previous live version is available.');
    if (liveAgentId !== line.live.agentId || previousAgentId !== target.agentId)
      throw new AppError(409, 'The live version changed. Reload before restoring it.');
    const deployment = this.db.prepare('SELECT line_id,revision FROM deployments WHERE agent_id=?').get(target.agentId);
    if (deployment?.line_id !== id || deployment.revision !== target.revision || !this.profileSnapshot(target.agentId))
      throw new AppError(409, 'The previous version does not belong to this line.');
    if (!line.phoneNumber || target.phoneNumber !== line.phoneNumber || line.live.phoneNumber !== line.phoneNumber)
      throw new AppError(409, 'The previous version belongs to a different phone number.');
    return target;
  }
  restoreLive(id, expected) {
    const target = this.rollbackTarget(id, expected);
    const line = this.line(id);
    return this.write({ ...line, previousLive: this.liveSnapshot(line), live: { ...target, activatedAt: new Date().toISOString() } });
  }
  recordCall(event) {
    const call = event?.call;
    if (!call || typeof call.call_id !== 'string' || call.call_id.length > 200 || typeof call.agent_id !== 'string')
      throw new AppError(400, 'Invalid call event.');
    const deployment = this.db.prepare('SELECT line_id,revision FROM deployments WHERE agent_id = ?').get(call.agent_id);
    if (!deployment) return null;
    const ranks = { call_started: 1, call_ended: 2, call_analyzed: 3 };
    const rank = ranks[event.event];
    if (!rank) return null;
    const previous = this.db.prepare('SELECT rank,value FROM calls WHERE id = ?').get(call.call_id);
    // Keep the original line association if a provider event reuses an ID after a transfer.
    if (previous && JSON.parse(previous.value).lineId !== deployment.line_id) return null;
    if (previous && previous.rank >= rank) {
      const record = JSON.parse(previous.value);
      // Late cost metadata may fill gaps, but cannot rewrite known usage or call outcomes.
      if (rank > 1) {
        const usage = mergeCallUsage(record.usage, call);
        if (JSON.stringify(usage) !== JSON.stringify(record.usage)) {
          record.usage = usage;
          this.db.prepare('UPDATE calls SET value=? WHERE id=?').run(JSON.stringify(record),call.call_id);
        }
      }
      return record;
    }
    const line = this.line(deployment.line_id);
    const old = previous ? JSON.parse(previous.value) : {};
    const string = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
    const date = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 8.64e15 ? new Date(value).toISOString() : null;
    const analysis = call.call_analysis && typeof call.call_analysis === 'object' && !Array.isArray(call.call_analysis) ? call.call_analysis : old.analysis ?? {};
    const savedSettings = this.db.prepare('SELECT value FROM booking_agent_settings WHERE agent_id = ?').get(call.agent_id);
    const snapshot = savedSettings ? JSON.parse(savedSettings.value) : {};
    const intakeFields = old.intakeFields ?? snapshot.intakeFields ?? [];
    const intakeAnswers = Object.fromEntries(intakeFields.map(field => [`intake_${field.key}`, string(analysis.custom_analysis_data?.[`intake_${field.key}`], 1500)]));
    const record = {
      workflow: old.workflow ?? snapshot.workflow ?? line.workflow, intakeFields, intakeAnswers,
      escalation: escalationForCall(analysis.custom_analysis_data || {}, snapshot),
      id: call.call_id, agentId: old.agentId || call.agent_id, lineId: line.id, lineName: line.name, revision: deployment.revision,
      direction: old.direction || string(call.direction, 20),
      fromNumber: string(call.from_number, 40) || (old.fromNumber && old.fromNumber !== 'Browser test' ? old.fromNumber : '') ||
        ((string(call.call_type, 40) || old.callType) === 'phone_call' ? 'Withheld' : 'Browser test'),
      callType: string(call.call_type, 40) || old.callType || '',
      disconnectionReason: string(call.disconnection_reason, 60) || old.disconnectionReason || '',
      status: event.event === 'call_analyzed' ? 'analysed' : string(call.call_status, 60) || event.event,
      summary: string(analysis.call_summary, 6000) || old.summary || '',
      transcript: string(call.transcript, 100000) || old.transcript || '', analysis,
      startedAt: date(call.start_timestamp) || old.startedAt || new Date().toISOString(),
      endedAt: date(call.end_timestamp) || old.endedAt || null,
      usage: mergeCallUsage(old.usage, rank > 1 ? call : {}, true),
    };
    this.db.prepare('INSERT INTO calls(id,line_id,rank,value) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET rank=excluded.rank,value=excluded.value')
      .run(record.id, record.lineId, rank, JSON.stringify(record));
    return record;
  }
  jobFromRow(row) {
    const call = JSON.parse(row.value);
    const review = row.review ? JSON.parse(row.review) : {
      revision: 0, status: 'new', owner: '', dueAt: '', notes: '', valuePence: null, reviewedAt: null,
    };
    const fields = {...call.analysis?.custom_analysis_data, ...call.intakeAnswers};
    call.analysis = {...call.analysis, custom_analysis_data: fields};
    const outcome = call.escalation?.urgent === true ? 'needs_callback' : callOutcome(fields.call_outcome);
    const base = ['caller_name', 'callback_number', 'request'];
    // A resolved question or spam call needs no contact details; the prompt deliberately does not collect them.
    const required = ['resolved', 'spam'].includes(outcome) ? []
      : call.workflow === 'custom_workflow' ? [...base, ...(call.intakeFields || []).filter(field => field.required).map(field => `intake_${field.key}`)]
      : postcodeWorkflows.includes(call.workflow) ? [...base, 'postcode'] : base;
    const missing = required
      .filter(key => typeof fields?.[key] !== 'string' || !fields[key].trim());
    const needsFollowUp = review.status === 'contacted' || (review.status === 'new' && !['resolved', 'spam'].includes(outcome));
    return { ...call, fromNumber: callerLabel(call), outcome, needsFollowUp, review, readiness: { missing, verified: false } };
  }
  jobs(lineId) {
    if (lineId) this.line(lineId);
    // shortcut: newest 1,000 analysed telephone calls; add pagination before a larger prototype.
    const fields = { caller_name: 200, callback_number: 80, postcode: 80, request: 4000, preferred_time: 1000, missing_details: 2000, call_outcome: 40, escalation_trigger: 40, unanswered_question_count: 8 };
    const projection = Object.entries(fields).map(([key, limit]) =>
      `'${key}', CASE WHEN json_type(calls.value, '$.analysis.custom_analysis_data.${key}') = 'text'
        THEN substr(json_extract(calls.value, '$.analysis.custom_analysis_data.${key}'), 1, ${limit}) ELSE '' END`).join(',');
    const rows = this.db.prepare(`SELECT json_set(json_remove(calls.value, '$.transcript', '$.analysis'),
      '$.analysis', json_object('custom_analysis_data', json_object(${projection}))) AS value, job_reviews.value AS review FROM calls
      LEFT JOIN job_reviews ON job_reviews.call_id = calls.id
      WHERE calls.rank = 3
        AND (json_extract(calls.value, '$.callType') = 'phone_call'
          OR (COALESCE(json_extract(calls.value, '$.callType'), '') = ''
            AND json_extract(calls.value, '$.fromNumber') != 'Browser test'))
        AND (? IS NULL OR calls.line_id = ?)
      ORDER BY calls.rowid DESC LIMIT 1001`).all(lineId || null, lineId || null);
    const jobs = rows.slice(0, 1000).map(row => this.jobFromRow(row));
    const open = jobs.filter(job => job.needsFollowUp);
    const resolved = jobs.filter(job => job.review.status === 'new' && ['resolved', 'spam'].includes(job.outcome));
    const booked = jobs.filter(job => job.review.status === 'booked');
    return { jobs, metrics: { total: jobs.length, open: open.length, resolved: resolved.length,
      overdue: open.filter(job => job.review.dueAt && Date.parse(job.review.dueAt) < Date.now()).length,
      booked: booked.length, bookedValuePence: booked.reduce((sum, job) => sum + (job.review.valuePence ?? 0), 0),
    }, limit: 1000, truncated: rows.length > 1000, metricsScope: 'returned_jobs' };
  }
  job(id) {
    const row = this.db.prepare(`SELECT calls.value, calls.rank, job_reviews.value AS review FROM calls
      LEFT JOIN job_reviews ON job_reviews.call_id = calls.id WHERE calls.id = ?`).get(id);
    if (!row) throw new AppError(404, 'Enquiry not found.');
    const job = this.jobFromRow(row);
    if (row.rank !== 3 || !(job.callType === 'phone_call' || (!job.callType && job.fromNumber !== 'Browser test')))
      throw new AppError(400, 'Only analysed telephone enquiries can be reviewed.');
    return job;
  }
  updateJob(id, input) {
    const job = this.job(id);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError(400, 'Send a review object.');
    if (!Number.isSafeInteger(input.revision) || input.revision < 0) throw new AppError(400, 'Invalid review revision.');
    if (input.revision !== job.review.revision) throw new AppError(409, 'This enquiry changed. Reload before saving.');
    if (!['new', 'contacted', 'booked', 'lost', 'closed'].includes(input.status)) throw new AppError(400, 'Invalid enquiry status.');
    const text = (key, max) => {
      if (typeof input[key] !== 'string' || input[key].length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(input[key]))
        throw new AppError(400, `Invalid ${key}.`);
      return input[key].trim();
    };
    const owner = text('owner', 100), notes = text('notes', 4000), dueAt = text('dueAt', 40);
    if (dueAt && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(dueAt) ||
      !Number.isFinite(Date.parse(dueAt)) || new Date(dueAt).toISOString().replace('.000Z', 'Z') !== dueAt.replace('.000Z', 'Z')))
      throw new AppError(400, 'Follow-up time must be a valid UTC ISO date.');
    if (input.valuePence !== null && (!Number.isSafeInteger(input.valuePence) || input.valuePence < 0 || input.valuePence > 1e10))
      throw new AppError(400, 'Value must be a non-negative amount in pence, or null.');
    if (input.status === 'booked' && (!owner || !notes))
      throw new AppError(400, 'Add an owner and a booking reference or confirmation note before marking booked.');
    const review = { revision: job.review.revision + 1, status: input.status, owner, dueAt, notes,
      valuePence: input.valuePence, reviewedAt: new Date().toISOString() };
    this.db.prepare('INSERT INTO job_reviews(call_id,value) VALUES(?,?) ON CONFLICT(call_id) DO UPDATE SET value=excluded.value')
      .run(id, JSON.stringify(review));
    return { ...job, review };
  }
  usage(lineIds) {
    if (!Array.isArray(lineIds) || lineIds.some(id=>typeof id!=='string')) throw new AppError(400,'Select the permitted phone lines.');
    const lines = [], companies = new Map(), allCalls = [];
    const query = this.db.prepare("SELECT json_extract(value,'$.callType') AS callType,json_extract(value,'$.usage.durationMs') AS durationMs,json_extract(value,'$.usage.retellCostUsdCents') AS retellCostUsdCents FROM calls WHERE line_id=?");
    for (const id of new Set(lineIds)) {
      const line = this.line(id), companyId = line.companyId || null;
      const calls = query.all(id).map(({callType,durationMs,retellCostUsdCents})=>({callType,usage:{durationMs,retellCostUsdCents}}));
      lines.push({lineId:id,companyId,...summarizeUsage(calls)});
      if (!companies.has(companyId)) companies.set(companyId,[]);
      for (const call of calls) { companies.get(companyId).push(call);allCalls.push(call); }
    }
    return {scope:'all_retained_calls',currency:'USD',costUnit:'cents',provider:'retell',
      notice:'Retell-reported call costs only; excludes separately billed telephony, messages, hosting, support and other costs. Unknown costs are not zero. Retention deletion removes calls from these totals. This is not a bill or a margin calculation.',
      totals:summarizeUsage(allCalls),companies:[...companies].map(([companyId,calls])=>({companyId,...summarizeUsage(calls)})),lines};
  }
  calls(lineId) {
    const query = lineId ? this.db.prepare('SELECT value FROM calls WHERE line_id = ? ORDER BY rowid DESC LIMIT 100').all(lineId)
      : this.db.prepare('SELECT value FROM calls ORDER BY rowid DESC LIMIT 100').all();
    return query.map(row => { const call = JSON.parse(row.value); return { ...call, fromNumber: callerLabel(call) }; }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
}
