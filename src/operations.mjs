import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './validation.mjs';

const catalog = {
  calendar_failed: ['calendar', 'Calendar action failed.', 'Check the calendar connection and review the request before trying again.'],
  calendar_uncertain: ['calendar', 'A calendar change could not be confirmed.', 'Check the calendar for an existing booking before retrying to avoid duplicates.'],
  crm_failed: ['customers', 'Customer system action failed.', 'Check the customer connection and review the request before trying again.'],
  crm_uncertain: ['customers', 'A customer record change could not be confirmed.', 'Check the original customer record before retrying the change.'],
  sms_failed: ['sms', 'A text could not be delivered.', 'Review the call and SMS delivery details; follow up manually if needed.'],
  sms_uncertain: ['sms', 'Text delivery could not be confirmed.', 'Check delivery with the SMS provider before sending another text.'],
  email_failed: ['email', 'A requested email was not sent.', 'Review the email log and follow up manually if needed.'],
  email_uncertain: ['email', 'Email sending could not be confirmed.', 'Check the sending mailbox before any manual follow-up; do not blindly resend.'],
  routing_failed: ['routing', 'A phone routing change failed.', 'Check the current phone route before attempting another change.'],
  routing_uncertain: ['routing', 'A phone routing change could not be confirmed.', 'Check the actual phone route with the provider before relying on the new setting.'],
  call_failed: ['phone', 'A call ended with a technical failure.', 'Review the call and contact the caller if their request still needs attention.'],
};
const components = ['phone', 'routing', 'calendar', 'customers', 'sms', 'email'];
const digest = value => createHash('sha256').update(value).digest('hex');
const parse = row => row ? JSON.parse(row.value) : null;

// Records observed failures; the separate notification worker never retries the failed business action.
export class Operations {
  constructor({store, now = Date.now}) {
    this.store = store; this.db = store.db; this.now = now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS operation_alerts (
        id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES lines(id), code TEXT NOT NULL,
        status TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(line_id, code));
      CREATE TABLE IF NOT EXISTS operation_failures (
        line_id TEXT NOT NULL REFERENCES lines(id), code TEXT NOT NULL, event_key TEXT NOT NULL,
        PRIMARY KEY(line_id, code, event_key));
      CREATE TABLE IF NOT EXISTS operation_observations (
        line_id TEXT NOT NULL REFERENCES lines(id), component TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(line_id, component));
      CREATE TABLE IF NOT EXISTS operation_alert_audit (
        id INTEGER PRIMARY KEY, alert_id TEXT NOT NULL REFERENCES operation_alerts(id),
        line_id TEXT NOT NULL REFERENCES lines(id), value TEXT NOT NULL);
    `);
    const columns = this.db.prepare("PRAGMA table_info(operation_failures)").all();
    if (!columns.some(column => column.name === 'call_id')) this.db.exec("ALTER TABLE operation_failures ADD COLUMN call_id TEXT");
  }
  transaction(fn) {
    this.db.exec('SAVEPOINT operation_change');
    try { const result = fn(); this.db.exec('RELEASE operation_change'); return result; }
    catch (error) { this.db.exec('ROLLBACK TO operation_change; RELEASE operation_change'); throw error; }
  }
  save(alert) {
    this.db.prepare(`INSERT INTO operation_alerts(id,line_id,code,status,value) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,value=excluded.value`)
      .run(alert.id, alert.lineId, alert.code, alert.status, JSON.stringify(alert));
    return alert;
  }
  audit(alert, action, actorId = 'system') {
    this.db.prepare('INSERT INTO operation_alert_audit(alert_id,line_id,value) VALUES(?,?,?)')
      .run(alert.id, alert.lineId, JSON.stringify({action, actorId, at:alert.updatedAt, version:alert.version}));
  }
  observation(lineId, component) {
    return parse(this.db.prepare('SELECT value FROM operation_observations WHERE line_id=? AND component=?').get(lineId, component)) || {};
  }
  observe(lineId, component, field, at) {
    const observation = this.observation(lineId, component);
    if (observation[field] && observation[field] >= at) return;
    observation[field] = at;
    this.db.prepare(`INSERT INTO operation_observations(line_id,component,value) VALUES(?,?,?)
      ON CONFLICT(line_id,component) DO UPDATE SET value=excluded.value`).run(lineId, component, JSON.stringify(observation));
  }
  recordFailure(lineId, {code, operationId, callId, observedAt} = {}) {
    this.store.line(lineId);
    if (!Object.hasOwn(catalog, code) || typeof operationId !== 'string' || !operationId || operationId.length > 1024)
      throw new AppError(400, 'A known failure code and stable operation ID are required.');
    if (callId && !this.db.prepare('SELECT id FROM calls WHERE id=? AND line_id=?').get(callId, lineId))
      throw new AppError(404, 'Call not found for this line.');
    const time = observedAt === undefined ? this.now() : Date.parse(observedAt);
    if (!Number.isFinite(time) || time > this.now() + 60000) throw new AppError(400, 'Invalid observation time.');
    return this.transaction(() => {
      const previous = parse(this.db.prepare('SELECT value FROM operation_alerts WHERE line_id=? AND code=?').get(lineId, code));
      const inserted = this.db.prepare('INSERT OR IGNORE INTO operation_failures(line_id,code,event_key,call_id) VALUES(?,?,?,?)').run(lineId, code, digest(operationId), callId || null);
      if (!inserted.changes) return previous;
      const at = new Date(time).toISOString(), [component, message, action] = catalog[code];
      const latest = !previous || at >= previous.lastSeenAt;
      const alert = this.save({id:previous?.id || randomUUID(), lineId, code, component, message, action,
        episode:previous && previous.status!=='resolved' ? previous.episode || previous.id : randomUUID(),
        status:'open', version:(previous?.version || 0) + 1, occurrences:(previous?.occurrences || 0) + 1,
        firstSeenAt:previous && previous.firstSeenAt < at ? previous.firstSeenAt : at,
        lastSeenAt:latest ? at : previous.lastSeenAt, updatedAt:new Date(this.now()).toISOString(),
        callId:latest ? callId || null : previous.callId});
      this.observe(lineId, component, 'lastFailureAt', at);
      this.audit(alert, previous?.status === 'resolved' ? 'reopened' : 'failure');
      return alert;
    });
  }
  recordSuccess(lineId, component, {observedAt} = {}) {
    this.store.line(lineId);
    if (!components.includes(component)) throw new AppError(400, 'Unknown connection component.');
    const time = observedAt === undefined ? this.now() : Date.parse(observedAt);
    if (!Number.isFinite(time) || time > this.now() + 60000) throw new AppError(400, 'Invalid observation time.');
    this.observe(lineId, component, 'lastSuccessAt', new Date(time).toISOString());
  }
  list(lineId, {includeResolved = false} = {}) {
    this.store.line(lineId);
    return this.db.prepare(`SELECT value FROM operation_alerts WHERE line_id=? ${includeResolved ? '' : "AND status != 'resolved'"} ORDER BY rowid DESC`)
      .all(lineId).map(parse).sort((a,b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }
  get(lineId, id) {
    this.store.line(lineId);
    const alert = parse(this.db.prepare('SELECT value FROM operation_alerts WHERE line_id=? AND id=?').get(lineId, id));
    if (!alert) throw new AppError(404, 'Alert not found.');
    return alert;
  }
  history(lineId, id) {
    this.get(lineId, id);
    return this.db.prepare('SELECT value FROM operation_alert_audit WHERE line_id=? AND alert_id=? ORDER BY id').all(lineId, id).map(parse);
  }
  update(lineId, id, {version, status} = {}, actorId = 'system') {
    if (!['acknowledged', 'resolved'].includes(status) || !Number.isInteger(version)) throw new AppError(400, 'Choose acknowledge or resolve with the current alert version.');
    if (typeof actorId !== 'string' || !/^[a-zA-Z0-9_:-]{1,128}$/.test(actorId)) throw new AppError(400, 'Invalid audit actor.');
    return this.transaction(() => {
      const previous = this.get(lineId, id);
      if (version !== previous.version) throw new AppError(409, 'This alert changed. Reload it before continuing.');
      if (previous.status === status) return previous;
      if (previous.status === 'resolved') throw new AppError(409, 'Resolved alerts reopen only when a new failure occurs.');
      const alert = this.save({...previous, status, version:version + 1, updatedAt:new Date(this.now()).toISOString()});
      this.audit(alert, status, actorId);
      return alert;
    });
  }
  status(lineId, configuration = {}) {
    const alerts = this.list(lineId);
    return components.map(component => {
      const settings = configuration[component] || {}, observed = this.observation(lineId, component);
      const openAlerts = alerts.filter(alert => alert.component === component).length;
      const successIsLatest = observed.lastSuccessAt && (!observed.lastFailureAt || observed.lastSuccessAt > observed.lastFailureAt);
      const recent = successIsLatest && this.now() - Date.parse(observed.lastSuccessAt) < 15 * 60000;
      const state = settings.configured === false ? 'unconfigured' : settings.connected === false ? 'disconnected'
        : openAlerts ? 'attention' : recent ? 'observed_ok' : 'unknown';
      return {component, state, openAlerts, ...observed};
    });
  }
  refreshOutboxes(lineId) {
    this.store.line(lineId);
    if(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='email_outbox'").get()) {
      // Requests already have a trusted line association before a call webhook exists.
      // If a call is present, require it to agree; never link another company's call.
      const rows=this.db.prepare(`SELECT o.call_id,c.id AS linked_call,o.status,json_extract(o.value,'$.updatedAt') AS updated_at
        FROM email_outbox o LEFT JOIN calls c ON c.id=o.call_id
        WHERE o.line_id=? AND (c.id IS NULL OR c.line_id=o.line_id) AND o.status IN ('failed','unknown','skipped','accepted')`).all(lineId);
      for(const row of rows) {
        const validTime=Number.isFinite(Date.parse(row.updated_at)) && Date.parse(row.updated_at)<=this.now()+60000;
        if(row.status==='accepted') {
          // Successful provider submission is an observation, never evidence of inbox delivery.
          if(validTime)this.recordSuccess(lineId,'email',{observedAt:row.updated_at});
        }else this.recordFailure(lineId,{code:row.status==='unknown'?'email_uncertain':'email_failed',operationId:`email_outbox:${row.call_id}`,callId:row.linked_call || undefined,
          ...(validTime?{observedAt:row.updated_at}:{})});
      }
    }
    if(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='customer_access'").get()) {
      const rows=this.db.prepare(`SELECT a.call_id,c.id AS linked_call,a.created,json_extract(a.value,'$.smsStatus') AS sms_status
        FROM customer_access a LEFT JOIN calls c ON c.id=a.call_id
        WHERE a.line_id=? AND (c.id IS NULL OR c.line_id=a.line_id)
        AND (a.status='failed' OR json_extract(a.value,'$.smsStatus') IN ('failed','unknown'))`).all(lineId);
      for(const row of rows)this.recordFailure(lineId,{code:row.sms_status==='unknown'?'sms_uncertain':'sms_failed',operationId:`customer_access:${row.call_id}`,callId:row.linked_call || undefined,
        ...(Number.isFinite(row.created) && row.created<=this.now()+60000 ? {observedAt:new Date(row.created).toISOString()} : {})});
    }
    for (const table of ['sms_outbox', 'owner_alert_outbox', 'handoff_outbox']) {
      if (!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      // Join persisted calls rather than trusting a recipient number or an unscoped outbox payload.
      const rows = this.db.prepare(`SELECT o.call_id,o.status,json_extract(o.value,'$.updatedAt') AS updated_at
        FROM ${table} o JOIN calls c ON c.id=o.call_id WHERE c.line_id=? AND o.status IN ('failed','unknown','delivered')`).all(lineId);
      for (const row of rows) {
        if (row.status === 'delivered') {
          if (Number.isFinite(Date.parse(row.updated_at)) && Date.parse(row.updated_at) <= this.now() + 60000)
            this.recordSuccess(lineId, 'sms', {observedAt:row.updated_at});
        } else this.recordFailure(lineId, {code:row.status === 'failed' ? 'sms_failed' : 'sms_uncertain', operationId:`${table}:${row.call_id}`, callId:row.call_id,
          ...(Number.isFinite(Date.parse(row.updated_at)) && Date.parse(row.updated_at) <= this.now() + 60000 ? {observedAt:row.updated_at} : {})});
      }
    }
    return this.list(lineId);
  }
}
