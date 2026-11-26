import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { AppError } from './validation.mjs';

const datasets = new Map();
const prefixes = { vodafone: 'VF', british_airways: 'BA', hvac: 'HVAC' };

export function demoDataset(name) {
  if (!Object.hasOwn(prefixes, name)) throw new AppError(403, 'This line has no enterprise demo.');
  if (!datasets.has(name)) {
    const data = JSON.parse(readFileSync(new URL(`../examples/datasets/${name}.json`, import.meta.url), 'utf8'));
    if (data.schemaVersion !== 1 || data.synthetic !== true || data.dataset !== name || !Array.isArray(data.customers)) throw new Error('Invalid synthetic dataset.');
    const customers = new Map(data.customers.map(customer => [customer.id, customer]));
    if (customers.size !== data.customers.length || !data.customers.every(customer => customer.synthetic === true && new RegExp(`^${prefixes[name]}-DEMO-\\d{4}$`).test(customer.id))) throw new Error('Invalid synthetic customer identifiers.');
    datasets.set(name, { ...data, customers });
  }
  return datasets.get(name);
}

const customerView = customer => {
  const { availableActions, scenario, ...record } = customer;
  return record;
};

// Customer fixtures never enter shared retrieval. Only one fictional record is exposed per call.
export class EnterpriseDemo {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS demo_sessions (
      agent_id TEXT NOT NULL, call_id TEXT NOT NULL, line_id TEXT NOT NULL REFERENCES lines(id),
      dataset TEXT NOT NULL, customer_id TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, call_id)
    );
    CREATE TABLE IF NOT EXISTS hvac_record_updates (
      call_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, line_id TEXT NOT NULL REFERENCES lines(id),
      customer_id TEXT NOT NULL, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hvac_booking_links (
      call_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, line_id TEXT NOT NULL REFERENCES lines(id),
      customer_id TEXT NOT NULL, site_id TEXT NOT NULL);`);
  }

  customerView(lineId, data, customer) {
    const view = customerView(customer);
    if (data.dataset !== 'hvac') return view;
    const updates = this.db.prepare('SELECT value FROM hvac_record_updates WHERE line_id=? AND customer_id=? ORDER BY rowid').all(lineId, customer.id).map(row => JSON.parse(row.value));
    const appointments = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='calendar_bookings'").get()
      ? this.db.prepare('SELECT b.value,l.site_id FROM hvac_booking_links l JOIN calendar_bookings b ON b.call_id=l.call_id WHERE l.line_id=? AND l.customer_id=? ORDER BY b.start').all(lineId, customer.id).map(row => {
        const b = JSON.parse(row.value);
        return { reference:b.eventId, status:b.status, needsReview:Boolean(b.needsReview), siteId:row.site_id, service:b.service, start:new Date(b.start).toISOString(), end:new Date(b.end).toISOString(), timezone:b.timezone, source:'Google Calendar result, last checked by Switchboard; not a live mirror' };
      }) : [];
    return { ...view, recordVersion:updates.length, currentDetails:Object.assign({}, ...updates.map(item => item.changes)), recordUpdates:updates, appointments };
  }

  selectedCustomer(call) {
    const {profile, data} = this.context(call);
    if (data.dataset !== 'hvac' || !profile.customerUpdatesEnabled || call.call_type !== 'phone_call') throw new AppError(403, 'Customer changes require an enabled HVAC telephone agent.');
    const row = this.db.prepare('SELECT * FROM demo_sessions WHERE agent_id=? AND call_id=?').get(call.agent_id, call.call_id);
    if (!row || row.line_id !== profile.id || row.dataset !== 'hvac') throw new AppError(403, 'Look up this call’s fictional customer before making a change.');
    return {profile, data, customer:data.customers.get(row.customer_id), state:JSON.parse(row.value)};
  }

  updateCustomer(call, args) {
    const {profile, data, customer, state} = this.selectedCustomer(call);
    const fields = ['serviceRequest','accessNotes','preferredContactTime'];
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !['updateToken','changes','confirmed'].includes(key)) || !state.updateToken || args.updateToken !== state.updateToken || args.confirmed !== true || !args.changes || typeof args.changes !== 'object' || Array.isArray(args.changes) || !Object.keys(args.changes).length || Object.keys(args.changes).some(key => !fields.includes(key)))
      throw new AppError(400, 'Use this call’s update token and explicitly confirm the permitted changes.');
    const changes = Object.fromEntries(fields.filter(key => Object.hasOwn(args.changes, key)).map(key => {
      const value = args.changes[key];
      if (typeof value !== 'string' || !value.trim() || value.length > 1000 || /[\u0000-\u001f]/.test(value)) throw new AppError(400, 'Each customer update must be plain text of 1–1000 characters.');
      return [key, value.trim()];
    }));
    const existing = this.db.prepare('SELECT * FROM hvac_record_updates WHERE call_id=?').get(call.call_id);
    if (existing) {
      const receipt = JSON.parse(existing.value);
      if (existing.agent_id !== call.agent_id || existing.line_id !== profile.id || existing.customer_id !== customer.id || JSON.stringify(receipt.changes) !== JSON.stringify(changes)) throw new AppError(409, 'This call already saved different changes. Ask the team to review further corrections.');
      return receipt;
    }
    const version = this.customerView(profile.id, data, customer).recordVersion;
    if (state.recordVersion !== version) throw new AppError(409, 'This customer changed during the call. Look up the same record again and reconfirm your changes.');
    const receipt = { status:'updated', reference:`HVAC-${randomUUID().slice(0,8).toUpperCase()}`, customerId:customer.id, version:version+1, changes, updatedAt:new Date().toISOString(), source:'Caller-confirmed information; not verified technical findings' };
    this.db.prepare('INSERT INTO hvac_record_updates VALUES(?,?,?,?,?)').run(call.call_id, call.agent_id, profile.id, customer.id, JSON.stringify(receipt));
    return receipt;
  }

  bookingContext(call, args) {
    const {profile, customer} = this.selectedCustomer(call);
    if (!profile.bookingEnabled) throw new AppError(403, 'Appointments are not enabled for this customer workflow.');
    if (!args) return null;
    if (args.confirmed !== true || typeof args.siteId !== 'string' || !customer.sites.some(site => site.id === args.siteId)) throw new AppError(400, 'Confirm the selected customer’s exact site before booking.');
    const existing = this.db.prepare('SELECT * FROM hvac_booking_links WHERE call_id=?').get(call.call_id);
    if (existing && (existing.agent_id !== call.agent_id || existing.line_id !== profile.id || existing.customer_id !== customer.id || existing.site_id !== args.siteId)) throw new AppError(409, 'This call already has a booking attempt for another site. Ask the team to review it.');
    // Pin the customer before any Google write; joining its durable booking avoids a second sync that can fail.
    if (!existing) this.db.prepare('INSERT INTO hvac_booking_links VALUES(?,?,?,?,?)').run(call.call_id, call.agent_id, profile.id, customer.id, args.siteId);
    return {customerId:customer.id, siteId:args.siteId};
  }

  overview(lineId, customerId = '') {
    const line = this.store.line(lineId), data = demoDataset(line.demoDataset);
    if (customerId && !data.customers.has(customerId)) throw new AppError(404, 'Use an exact fictional customer ID from this demo.');
    const customers = [...data.customers.values()];
    const counts = Object.fromEntries(['services', 'sites', 'assets', 'jobs', 'visits', 'invoices', 'bookings', 'bags', 'cases', 'history'].map(key => [key, customers.reduce((sum, customer) => sum + (customer[key]?.length || 0), 0)]));
    return {
      synthetic: true, dataset: data.dataset, asOf: data.asOf, customerCount: customers.length, counts,
      scenarios: customers.slice(0, 8).map(customer => ({ customerId: customer.id, name: customer.name, ...customer.scenario })),
      customer: customerId ? this.customerView(lineId, data, data.customers.get(customerId)) : null,
      recentReceipts: this.db.prepare('SELECT customer_id,value FROM demo_sessions WHERE line_id=? AND dataset=? ORDER BY updated_at DESC LIMIT 20').all(lineId, line.demoDataset)
        .flatMap(row => JSON.parse(row.value).receipts.map(receipt => ({ customerId: row.customer_id, ...receipt }))).slice(0, 20),
    };
  }

  context(call) {
    if (!call || !['web_call', 'phone_call'].includes(call.call_type) || call.call_status !== 'ongoing' || typeof call.agent_id !== 'string' || !call.agent_id || call.agent_id.length > 200 || typeof call.call_id !== 'string' || !call.call_id || call.call_id.length > 200)
      throw new AppError(400, 'An ongoing demo call is required.');
    const profile = this.store.profileSnapshot(call.agent_id);
    if (!profile?.demoDataset) throw new AppError(403, 'This agent has no enterprise demo.');
    if (call.call_type === 'phone_call' && (profile.demoDataset !== 'hvac' || call.direction !== 'inbound')) throw new AppError(400, 'Only inbound HVAC demo calls may read telephone fixtures.');
    return { profile, data: demoDataset(profile.demoDataset) };
  }

  lookup(call, args) {
    const { profile, data } = this.context(call);
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'customerId') || typeof args.customerId !== 'string' || !new RegExp(`^${prefixes[data.dataset]}-DEMO-\\d{4}$`).test(args.customerId))
      throw new AppError(400, 'Supply one exact fictional customer ID from this company demo.');
    let row = this.db.prepare('SELECT * FROM demo_sessions WHERE agent_id=? AND call_id=?').get(call.agent_id, call.call_id);
    if (row && (row.customer_id !== args.customerId || row.line_id !== profile.id || row.dataset !== data.dataset)) throw new AppError(409, 'This practice call already has a different fictional customer. Start a new call to change cases.');
    const customer = data.customers.get(args.customerId);
    if (!customer) throw new AppError(404, 'Fictional customer not found. Ask for the scenario card ID; do not guess another.');
    if (!row) {
      const state = { actions: customer.availableActions.map(action => ({ ...action, token: randomUUID() })), receipts: [] };
      this.db.prepare('INSERT INTO demo_sessions VALUES(?,?,?,?,?,?,?)').run(call.agent_id, call.call_id, profile.id, data.dataset, customer.id, JSON.stringify(state), new Date().toISOString());
      row = { value: JSON.stringify(state) };
    }
    const state = JSON.parse(row.value);
    const view = this.customerView(profile.id, data, customer);
    if (data.dataset === 'hvac' && profile.customerUpdatesEnabled && call.call_type === 'phone_call') {
      state.updateToken ||= randomUUID();
      state.recordVersion = view.recordVersion;
      this.db.prepare('UPDATE demo_sessions SET value=? WHERE agent_id=? AND call_id=?').run(JSON.stringify(state),call.agent_id,call.call_id);
    }
    return {
      mode: 'synthetic_demo', asOf: data.asOf,
      message: 'Fictional scenario selection, not identity verification. All figures, service status and dates below are invented demo data. No real company system is connected.',
      customer: view,
      ...(state.updateToken && profile.customerUpdatesEnabled && call.call_type === 'phone_call' ? {updateToken:state.updateToken, writableFields:['serviceRequest','accessNotes','preferredContactTime']} : {}),
      availableActions: state.actions.map(({ token, label, targetId, confirmationText, preconditions }) => ({ actionToken: token, label, targetId, confirmationText, preconditions })),
      completedActions: state.receipts,
    };
  }

  complete(call, args) {
    const { profile, data } = this.context(call);
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !['actionToken', 'confirmed'].includes(key)) || typeof args.actionToken !== 'string' || !/^[a-f0-9-]{36}$/.test(args.actionToken) || args.confirmed !== true)
      throw new AppError(400, 'Read back a returned demo action and obtain explicit agreement before completing it.');
    const row = this.db.prepare('SELECT * FROM demo_sessions WHERE agent_id=? AND call_id=?').get(call.agent_id, call.call_id);
    if (!row || row.line_id !== profile.id || row.dataset !== data.dataset) throw new AppError(403, 'Select this call’s fictional customer first.');
    const state = JSON.parse(row.value);
    const action = state.actions.find(item => item.token === args.actionToken);
    if (!action) throw new AppError(403, 'This action was not offered to this practice call.');
    const existing = state.receipts.find(receipt => receipt.actionId === action.id);
    if (existing) return existing;
    const receipt = { status: 'simulated_completed', reference: `DEMO-${randomUUID().slice(0, 8).toUpperCase()}`, actionId: action.id,
      label: action.label, targetId: action.targetId, summary: action.summary, outcome: action.changes.demoOutcome,
      completedAt: new Date().toISOString(), message: 'Recorded only in this fictional practice session. No real account, booking, payment, message or service was changed.' };
    state.receipts.push(receipt);
    this.db.prepare('UPDATE demo_sessions SET value=?,updated_at=? WHERE agent_id=? AND call_id=?').run(JSON.stringify(state), receipt.completedAt, call.agent_id, call.call_id);
    return receipt;
  }
}
