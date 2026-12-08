import { AppError } from './validation.mjs';

const number = value => typeof value === 'string' && /^\+[1-9]\d{7,14}$/.test(value);
const modes = ['direct', 'all_calls', 'missed_calls', 'out_of_hours'];
const now = () => new Date().toISOString();

// Authentication and company ownership are enforced by the HTTP caller before every method.
export class RoutingService {
  constructor({ store, provider }) {
    this.store = store;
    this.db = store.db;
    this.provider = provider;
    this.busy = new Set();
    this.db.exec(`CREATE TABLE IF NOT EXISTS line_routing (
      line_id TEXT PRIMARY KEY REFERENCES lines(id), version INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS routing_operations (
      line_id TEXT NOT NULL REFERENCES lines(id), operation_id TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(line_id, operation_id));
      CREATE TABLE IF NOT EXISTS routing_audit (
      id INTEGER PRIMARY KEY, line_id TEXT NOT NULL REFERENCES lines(id), value TEXT NOT NULL);`);
  }

  get(lineId) {
    this.store.line(lineId);
    const row = this.db.prepare('SELECT value FROM line_routing WHERE line_id=?').get(lineId);
    return row ? JSON.parse(row.value) : { version: 0, mode: 'direct', businessNumber: '', fallbackNumber: '',
      carrierStatus: 'not_required', observed: null, operation: null, lastError: null };
  }

  audit(lineId) {
    this.store.line(lineId);
    return this.db.prepare('SELECT value FROM routing_audit WHERE line_id=? ORDER BY id DESC LIMIT 50').all(lineId).map(row => JSON.parse(row.value));
  }

  write(lineId, previous, next, event, actor = 'owner', operation = null) {
    const value = { ...next, version: previous.version + 1, updatedAt: now() };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(lineId);
      if (current.version !== previous.version) throw new AppError(409, 'Routing changed. Reload before continuing.');
      this.db.prepare('INSERT INTO line_routing(line_id,version,value) VALUES(?,?,?) ON CONFLICT(line_id) DO UPDATE SET version=excluded.version,value=excluded.value')
        .run(lineId, value.version, JSON.stringify(value));
      if (operation) this.db.prepare('INSERT INTO routing_operations(line_id,operation_id,value) VALUES(?,?,?) ON CONFLICT(line_id,operation_id) DO UPDATE SET value=excluded.value')
        .run(lineId, operation.id, JSON.stringify(operation));
      this.db.prepare('INSERT INTO routing_audit(line_id,value) VALUES(?,?)').run(lineId, JSON.stringify({ event, actor: String(actor).slice(0, 200), at: value.updatedAt, version: value.version, operationId: operation?.id || null }));
      this.db.exec('COMMIT');
      return value;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  assertEditable(lineId, state, version) {
    if (this.busy.has(lineId) || ['pending', 'uncertain'].includes(state.operation?.status))
      throw new AppError(409, 'Check the pending routing change before making another change.');
    if (!Number.isInteger(version) || version !== state.version) throw new AppError(409, 'Routing changed. Reload before continuing.');
  }

  validateFallback(lineId, fallbackNumber, businessNumber) {
    const line = this.store.line(lineId);
    const receiving = line.live?.phoneNumber || line.phoneNumber;
    if (fallbackNumber && (!number(fallbackNumber) || fallbackNumber === receiving || fallbackNumber === businessNumber))
      throw new AppError(400, 'Use a different direct fallback number that does not forward back to Switchboard.');
    if (fallbackNumber && this.store.lines().some(other => other.id !== lineId && [other.phoneNumber, other.live?.phoneNumber].includes(fallbackNumber)))
      throw new AppError(400, 'The fallback cannot be another Switchboard phone line.');
    // External carrier forwarding cannot be inspected: the owner must confirm this direct destination.
  }

  save(lineId, input, actor) {
    const state = this.get(lineId);
    this.assertEditable(lineId, state, input.version);
    if (!modes.includes(input.mode)) throw new AppError(400, 'Choose a valid routing mode.');
    const businessNumber = input.businessNumber || '', fallbackNumber = input.fallbackNumber || '';
    if (businessNumber && !number(businessNumber)) throw new AppError(400, 'Use an international business number such as +442079460001.');
    if (input.mode !== 'direct' && !businessNumber) throw new AppError(400, 'Enter the existing business number for carrier forwarding.');
    const line = this.store.line(lineId);
    if (input.mode !== 'direct' && [line.phoneNumber, line.live?.phoneNumber].includes(businessNumber))
      throw new AppError(400, 'The existing business number must differ from the Switchboard receiving number.');
    this.validateFallback(lineId, fallbackNumber, businessNumber);
    return this.write(lineId, state, { ...state, mode: input.mode, businessNumber, fallbackNumber,
      carrierStatus: input.mode === 'direct' ? 'not_required' : input.carrierConfirmed === true ? 'operator_confirmed' : 'setup_needed',
      carrierConfirmedAt: input.mode !== 'direct' && input.carrierConfirmed === true ? now() : null }, 'settings_saved', actor);
  }

  live(lineId) {
    const line = this.store.line(lineId);
    const live = this.store.liveSnapshot(line);
    if (!live?.phoneNumber || !number(live.phoneNumber)) throw new AppError(409, 'Activate and test this phone line before changing live routing.');
    return live;
  }

  assertBinding(observed, live) {
    if (observed.hasWebhook || observed.agents.length !== 1 || observed.agents[0].agentId !== live.agentId || observed.agents[0].version !== live.version)
      throw new AppError(409, 'Retell routing no longer matches this line. Check its agent assignment before continuing.');
    if (typeof observed.paused !== 'boolean') throw new AppError(409, 'Retell did not expose a supported pause state for this number. Configure routing with your telephony provider.');
  }

  async check(lineId, actor) {
    if (this.busy.has(lineId)) throw new AppError(409, 'Routing change is still running. Try checking again shortly.');
    const state = this.get(lineId), live = this.live(lineId);
    const observed = await this.provider.getRouting(live.phoneNumber);
    this.assertBinding(observed, live);
    const operation = state.operation && ['pending', 'uncertain'].includes(state.operation.status)
      ? { ...state.operation, status: observed.paused === state.operation.paused && observed.fallbackNumber === state.operation.fallbackNumber ? 'verified' : 'not_applied', checkedAt: now() } : state.operation;
    return this.write(lineId, state, { ...state, observed: { ...observed, checkedAt: now() }, operation, lastError: null }, 'provider_checked', actor, operation);
  }

  async setPaused(lineId, input, actor) {
    if (input.confirmed !== true || typeof input.paused !== 'boolean' || !/^[A-Za-z0-9_-]{8,100}$/.test(input.operationId || ''))
      throw new AppError(400, 'Confirm the routing change and provide a unique operation ID.');
    const state = this.get(lineId);
    const receipt = this.db.prepare('SELECT value FROM routing_operations WHERE line_id=? AND operation_id=?').get(lineId, input.operationId);
    if (receipt) {
      const operation = JSON.parse(receipt.value);
      if (operation.paused !== input.paused || operation.requestVersion !== input.version) throw new AppError(409, 'This operation ID belongs to a different routing request.');
      return { ...this.get(lineId), receipt: operation };
    }
    this.assertEditable(lineId, state, input.version);
    const live = this.live(lineId);
    this.validateFallback(lineId, state.fallbackNumber, state.businessNumber);
    if (!state.fallbackNumber || input.fallbackConfirmed !== true)
      throw new AppError(400, 'Confirm the direct fallback number is answered and does not forward back to Switchboard.');
    let operation = { id: input.operationId, requestVersion: input.version, paused: input.paused,
      fallbackNumber: state.fallbackNumber, phoneNumber: live.phoneNumber, status: 'pending', startedAt: now() };
    let current = this.write(lineId, state, { ...state, operation, lastError: null }, 'change_requested', actor, operation);
    this.busy.add(lineId);
    let attempted = false;
    try {
      const before = await this.provider.getRouting(live.phoneNumber);
      this.assertBinding(before, live);
      // shortcut: Retell has no conditional PATCH; avoid dashboard changes while this request runs.
      attempted = true;
      let writeError;
      try { await this.provider.setRouting(live.phoneNumber, { fallbackNumber: state.fallbackNumber, paused: input.paused }); }
      catch (error) { writeError = error; }
      const observed = await this.provider.getRouting(live.phoneNumber);
      this.assertBinding(observed, live);
      if (observed.paused !== input.paused || observed.fallbackNumber !== state.fallbackNumber)
        throw writeError || new AppError(502, 'Retell did not confirm the requested routing.');
      operation = { ...operation, status: 'verified', checkedAt: now() };
      return this.write(lineId, current, { ...current, observed: { ...observed, checkedAt: now() }, operation, lastError: null }, 'change_verified', actor, operation);
    } catch {
      operation = { ...operation, status: attempted ? 'uncertain' : 'failed', checkedAt: now() };
      return this.write(lineId, current, { ...current, operation, lastError: attempted
        ? 'The routing result is uncertain. Check provider status before another change; calls may already be redirected.'
        : 'The routing pre-check failed; no routing update was sent. Check the provider connection and agent assignment.' }, `change_${operation.status}`, actor, operation);
    } finally { this.busy.delete(lineId); }
  }
}
