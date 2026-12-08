import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AppError } from './validation.mjs';
import { supportedNumber } from './sms.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (message, status = 400) => { throw new AppError(status, message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const clean = (value, max = 1000) => typeof value === 'string' && value.trim().length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const reference = value => clean(value, 100) && /^[\p{L}\p{N} _./-]+$/u.test(value.trim());
const pending = () => ({status:'pending', message:'Access is not verified. This does not confirm SMS delivery or that an account matched. If a link arrived, open it privately and explicitly approve this call. If it has not arrived, offer human follow-up or general questions; do not keep the caller waiting or promise a resend.'});

// Strict flat records: nested documents belong in approved knowledge, not customer fields.
export function parseCustomerImport(format, data, {maxBytes=180000} = {}) {
  if (typeof data !== 'string' || Buffer.byteLength(data) > maxBytes) fail(`Customer data exceeds the ${Math.round(maxBytes/1000)} KB limit.`);
  let rows;
  if (format === 'json') {
    try { rows = JSON.parse(data); } catch { fail('Invalid JSON. Use an array of flat customer objects.'); }
  } else if (format === 'csv') {
    const table = []; let row = [], cell = '', quoted = false, closed = false;
    const source = data.replace(/^\uFEFF/, '');
    for (let i = 0; i < source.length; i++) {
      const c = source[i];
      if (quoted) {
        if (c === '"' && source[i+1] === '"') { cell += '"'; i++; }
        else if (c === '"') { quoted = false; closed = true; }
        else cell += c;
      } else if (c === ',' || c === '\n' || c === '\r') {
        row.push(cell); cell = ''; closed = false;
        if (c !== ',') { if (row.some(v => v !== '')) table.push(row); row = []; if (c === '\r' && source[i+1] === '\n') i++; }
      } else if (c === '"' && cell === '' && !closed) quoted = true;
      else { if (closed || c === '"') fail('Invalid CSV quoting.'); cell += c; }
    }
    if (quoted) fail('Unclosed CSV quote.');
    row.push(cell); if (row.some(v => v !== '')) table.push(row);
    const headers = table.shift();
    if (!headers?.length || new Set(headers).size !== headers.length) fail('CSV needs unique column names.');
    rows = table.map(values => { if (values.length !== headers.length) fail('CSV rows must match the header column count.'); return Object.fromEntries(headers.map((h,i) => [h,values[i]])); });
  } else fail('Choose CSV or JSON.');
  if (!Array.isArray(rows) || !rows.length || rows.length > 500) fail('Import 1–500 customer rows at a time.');
  if (rows.some(row => !object(row) || Object.keys(row).length > 30 || Object.entries(row).some(([k,v]) => !clean(k,80) || !k.trim() || ['__proto__','prototype','constructor'].includes(k) || !['string','number','boolean'].includes(typeof v) || !clean(String(v))))) fail('Use flat rows with up to 30 named text, number or boolean fields; each value is limited to 1,000 characters.');
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([k,v]) => [k,String(v).trim()])));
}

export class CustomerRecords {
  constructor({store, sender, baseUrl = '', now = Date.now}) {
    Object.assign(this, {store, db:store.db, sender, baseUrl, now});
    this.db.exec(`CREATE TABLE IF NOT EXISTS customer_records (
      line_id TEXT NOT NULL REFERENCES lines(id), reference TEXT NOT NULL, phone TEXT NOT NULL, version INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(line_id,reference), UNIQUE(line_id,phone));
      CREATE TABLE IF NOT EXISTS customer_access (
      call_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, line_id TEXT NOT NULL REFERENCES lines(id), reference TEXT NOT NULL, phone_hash TEXT NOT NULL,
      token_hash TEXT UNIQUE, created INTEGER NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS customer_access_rate ON customer_access(phone_hash,created);
      CREATE TABLE IF NOT EXISTS customer_changes (
      id INTEGER PRIMARY KEY, line_id TEXT NOT NULL, reference TEXT NOT NULL, call_id TEXT, value TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS customer_changes_call ON customer_changes(call_id) WHERE call_id IS NOT NULL;`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if(!this.db.prepare('PRAGMA table_info(customer_records)').all().some(column=>column.name==='customer_key')) this.db.exec('ALTER TABLE customer_records ADD COLUMN customer_key TEXT');
      for(const row of this.db.prepare('SELECT line_id,reference FROM customer_records WHERE customer_key IS NULL').all()) this.db.prepare('UPDATE customer_records SET customer_key=? WHERE line_id=? AND reference=?').run(randomUUID(),row.line_id,row.reference);
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS customer_records_key ON customer_records(customer_key); COMMIT');
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
  }
  record(lineId, id) {
    const row = this.db.prepare('SELECT * FROM customer_records WHERE line_id=? AND reference=?').get(lineId,id);
    return row ? {...row, value:JSON.parse(row.value)} : null;
  }
  count(lineId) { return this.db.prepare('SELECT count(*) AS n FROM customer_records WHERE line_id=?').get(lineId).n; }
  validateConfig(current, next) {
    if (!this.count(current.id)) return;
    const mapping = p => JSON.stringify([p.customerReferenceColumn,p.customerPhoneColumn,(p.customerFields || []).map(({key,source}) => [key,source])]);
    if (mapping(current) !== mapping({...current,...next})) fail('Imported records already use this mapping. Keep its columns and keys; field permissions may still be changed. Use a new line for a different schema.',409);
  }
  import(lineId, input, {onImport,maxBytes=180000} = {}) {
    const line = this.store.line(lineId); this.store.checkRevision(line,input.revision);
    if (line.demoDataset || !line.customerFields?.length) fail('Configure a customer field mapping on a non-demo line first.');
    const rows = parseCustomerImport(input.format,input.data,{maxBytes}), ids = new Set(), phones = new Set();
    const records = rows.map((row,i) => {
      const id = row[line.customerReferenceColumn], phone = row[line.customerPhoneColumn];
      if (!reference(id) || !supportedNumber(phone)) fail(`Row ${i+1}: provide a reference and a supported UK/US mobile in international format.`);
      if (ids.has(id) || phones.has(phone)) fail(`Row ${i+1}: duplicate reference or verification mobile. Shared phones need a separately reviewed verification method.`);
      ids.add(id); phones.add(phone);
      if (this.record(lineId,id) || this.db.prepare('SELECT 1 FROM customer_records WHERE line_id=? AND phone=?').get(lineId,phone)) fail(`Row ${i+1}: a reference or phone already exists. Imports never overwrite existing customer changes.`,409);
      const fields = Object.fromEntries(line.customerFields.map(f => {
        if (!Object.hasOwn(row,f.source)) fail(`Row ${i+1}: missing mapped column ${f.source}.`);
        return [f.key,row[f.source]];
      }));
      return {reference:id,phone,fields};
    });
    if (this.count(lineId)+records.length > 2000) fail('This prototype supports 2,000 imported customers per line.');
    const digest = hash(JSON.stringify([lineId,line.revision,records]));
    if (input.confirmed !== true) return {status:'preview', digest, count:records.length, sample:records.slice(0,3).map(({reference,fields}) => ({reference,fields})), message:'New records only. This is an imported snapshot; later changes are stored in Switchboard, not written back to the source file.'};
    if (input.digest !== digest) fail('Preview this exact file and mapping again before importing.',409);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const record of records) {
        const value = {fields:record.fields, source:input.format+' import', importedAt:new Date(this.now()).toISOString()};
        this.db.prepare('INSERT INTO customer_records(line_id,reference,phone,version,value,customer_key) VALUES(?,?,?,?,?,?)').run(lineId,record.reference,record.phone,1,JSON.stringify(value),randomUUID());
        this.audit(lineId,record.reference,null,{kind:'import',version:1,source:value.source});
      }
      if (onImport) onImport();
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return {status:'imported', count:records.length};
  }
  appointments(lineId, customerId) {
    // Stored outcomes only: Google changes are not synchronised by a customer-record read.
    return this.db.prepare("SELECT value FROM calendar_bookings WHERE json_extract(value,'$.customer.lineId')=? AND json_extract(value,'$.customer.customerId')=? ORDER BY start DESC, rowid DESC LIMIT 20").all(lineId,customerId).map(row => {
      const value=JSON.parse(row.value);
      return {reference:value.eventId,status:value.status,service:value.service,start:new Date(value.start).toISOString(),end:new Date(value.end).toISOString(),timezone:value.timezone,needsReview:Boolean(value.needsReview)};
    });
  }
  overview(lineId, id = '') {
    const line = this.store.line(lineId), record = id ? this.record(lineId,id) : null;
    const changes = record ? this.db.prepare('SELECT value FROM customer_changes WHERE line_id=? AND reference=? ORDER BY id DESC LIMIT 50').all(lineId,id).map(r => JSON.parse(r.value)) : [];
    const appointments = record ? this.appointments(lineId,id) : [];
    return {count:this.count(lineId), capabilities:['import_csv','import_json','read','create','update_allowed_fields'], source:'Switchboard imported records; no external CRM sync', enabled:!!line.customerRecordsEnabled,
      customer:record ? {customerKey:record.customer_key,reference:id,version:record.version,fields:record.value.fields,source:record.value.source,changes,appointments} : null};
  }
  context(call) {
    if (!call || call.call_type !== 'phone_call' || call.direction !== 'inbound' || call.call_status !== 'ongoing' || !clean(call.call_id,200) || !call.call_id || !clean(call.agent_id,200) || !call.agent_id) fail('An ongoing inbound telephone call is required.',403);
    const profile = this.store.profileSnapshot(call.agent_id);
    if (!profile?.customerRecordsEnabled || profile.demoDataset) fail('Customer access is not enabled for this agent.',403);
    const recorded = this.db.prepare('SELECT rank FROM calls WHERE id=?').get(call.call_id);
    if (recorded?.rank >= 2) fail('This call has ended.',403);
    return profile;
  }
  access(call, profile) {
    const row = this.db.prepare('SELECT * FROM customer_access WHERE call_id=?').get(call.call_id);
    if (row && (row.agent_id !== call.agent_id || row.line_id !== profile.id)) fail('This verification belongs to a different call or client.',403);
    return row ? {...row,value:JSON.parse(row.value)} : null;
  }
  async requestAccess(call,args) {
    const profile = this.context(call);
    if (!object(args) || args.confirmed !== true || !['existing','new'].includes(args.mode)) fail('Ask permission before sending a verification message.');
    if (args.mode === 'existing' && !reference(args.customerReference)) fail('Ask for the company customer reference.');
    if (args.mode === 'new' && (!profile.customerCreateEnabled || !supportedNumber(call.from_number))) fail('New records require an enabled line and a supported incoming mobile number.',403);
    if (this.access(call,profile)) return pending();
    if (!this.sender.configured || !this.baseUrl) fail('Verification is unavailable. Ask the team for help.',503);
    const found = args.mode === 'existing' ? this.record(profile.id,args.customerReference.trim()) : null;
    const phone = args.mode === 'new' ? call.from_number : found?.phone;
    const duplicate = args.mode === 'new' && this.db.prepare('SELECT 1 FROM customer_records WHERE line_id=? AND phone=?').get(profile.id,phone);
    const rateKey = hash(phone || `unknown:${profile.id}:${args.customerReference}`);
    const count = this.db.prepare('SELECT count(*) AS n FROM customer_access WHERE phone_hash=? AND created>?').get(rateKey,this.now()-3600000).n;
    const lineCount = this.db.prepare('SELECT count(*) AS n FROM customer_access WHERE line_id=? AND created>?').get(profile.id,this.now()-3600000).n;
    if (lineCount >= 30) fail('Verification is temporarily limited. Ask the team for help.',429);
    const token = randomBytes(32).toString('hex');
    const eligible = phone && !duplicate && count < 3;
    const id = args.mode === 'new' ? 'C-'+randomUUID() : args.customerReference.trim();
    const value = {mode:args.mode, ...(args.mode === 'new' ? {phone} : {}), contactHash:found ? hash(found.phone) : rateKey};
    this.db.prepare('INSERT INTO customer_access VALUES(?,?,?,?,?,?,?,?,?,?)').run(call.call_id,call.agent_id,profile.id,id,rateKey,eligible ? hash(token) : null,this.now(),this.now()+300000,'pending',JSON.stringify(value));
    if (eligible) {
      // Claim before I/O. An uncertain send is never retried automatically; the secret is never persisted or returned to the model.
      try {
        const receipt = await this.sender.send(phone,`${profile.businessName.slice(0,80)}: You requested customer access on a phone call. Approve only if you are on that call: ${this.baseUrl}/verify#${token}\nExpires in 5 minutes. Do not share or read this link aloud. Ignore if you did not request it.`);
        if (receipt.status === 'failed') this.db.prepare("UPDATE customer_access SET token_hash=NULL,status='failed',value=json_set(value,'$.smsStatus','failed') WHERE call_id=?").run(call.call_id);
      } catch(error) {
        if(error.definite) this.db.prepare("UPDATE customer_access SET token_hash=NULL,status='failed',value=json_set(value,'$.smsStatus','failed') WHERE call_id=?").run(call.call_id);
        // A possibly delivered link can still be used until expiry; record uncertainty without resending.
        else this.db.prepare("UPDATE customer_access SET value=json_set(value,'$.smsStatus','unknown') WHERE call_id=?").run(call.call_id);
      }
    }
    return pending();
  }
  approval(token, confirmed = false) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) fail('This approval link is invalid or expired.',403);
    const row = this.db.prepare('SELECT * FROM customer_access WHERE token_hash=?').get(hash(token));
    if (!row || row.expires <= this.now() || row.status !== 'pending') fail('This approval link is invalid, expired or already used.',403);
    const profile = this.store.profileSnapshot(row.agent_id), call = {call_id:row.call_id,agent_id:row.agent_id,call_type:'phone_call',direction:'inbound',call_status:'ongoing'};
    this.context(call);
    const value = JSON.parse(row.value);
    if (value.mode === 'existing' && hash(this.record(row.line_id,row.reference)?.phone || '') !== value.contactHash) fail('The registered contact changed. Ask the team for help.',403);
    if (!confirmed) return {businessName:profile.businessName, action:value.mode === 'new' ? 'Create your customer record' : 'Access your customer record', permissions:profile.customerFields.filter(f => f.readable || f.writable).map(f => `${f.label}: ${f.writable ? 'read and save agreed changes' : 'read'}`), booking:!!profile.bookingEnabled};
    const result = this.db.prepare("UPDATE customer_access SET status='verified',token_hash=NULL,value=json_remove(value,'$.smsStatus'),expires=? WHERE call_id=? AND status='pending' AND expires>?").run(this.now()+600000,row.call_id,this.now());
    if (!result.changes) fail('This approval link was already used.',409);
    this.audit(row.line_id,row.reference,null,{kind:'contact_verified',callId:row.call_id,method:'sms_link', expiresAt:new Date(this.now()+600000).toISOString()});
    return {status:'verified',message:'Access approved for this call. Return to the phone conversation.'};
  }
  verified(call) {
    const profile = this.context(call), access = this.access(call,profile);
    if (!access || access.status !== 'verified' || access.expires <= this.now()) fail('Customer access is not verified or has expired. Ask the team for help.',403);
    const record = this.record(profile.id,access.reference);
    if (access.value.mode === 'existing' && (!record || hash(record.phone) !== access.value.contactHash)) fail('The registered contact changed. Ask the team for help.',403);
    return {profile,access,record};
  }
  read(call) {
    const profile = this.context(call), access = this.access(call,profile);
    if (!access) return {status:'not_requested',message:'No verification request has been made on this call, so no verification text has been sent. With the customer reference and explicit SMS permission, call request_customer_access now. Otherwise ask for the missing reference or permission. Do not say a text is on its way.'};
    if (access.status !== 'verified' || access.expires <= this.now()) return pending();
    const state = this.verified(call);
    return {status:'verified',customerKey:state.record?.customer_key || null,customerReference:access.reference,version:state.record?.version || 0,fields:Object.fromEntries(profile.customerFields.filter(f=>f.readable).map(f=>[f.key,state.record?.value.fields[f.key] || ''])), fieldLabels:Object.fromEntries(profile.customerFields.filter(f=>f.readable).map(f=>[f.key,f.label])), writableFields:profile.customerFields.filter(f=>f.writable).map(f=>f.key), needsCreation:!state.record, appointments:state.record ? this.appointments(profile.id,access.reference) : [], appointmentStatusNotice:'Latest 20 stored appointment outcomes, ordered by start time. A confirmed status records the last checked calendar result, not current availability; later changes or cancellations are not synchronised here. Pending or needsReview results are not confirmed. Ask the team to check before replacing, cancelling or booking again.'};
  }
  audit(lineId,id,callId,value) { this.db.prepare('INSERT INTO customer_changes(line_id,reference,call_id,value) VALUES(?,?,?,?)').run(lineId,id,callId,JSON.stringify({...value,at:new Date(this.now()).toISOString()})); }
  save(call,args) {
    const {profile,access,record} = this.verified(call);
    if (!object(args) || args.confirmed !== true || !Number.isInteger(args.version) || !object(args.changes) || !Object.keys(args.changes).length) fail('Read back the changes and obtain agreement before saving.');
    const allowed = new Set(profile.customerFields.filter(f=>f.writable).map(f=>f.key));
    if (Object.entries(args.changes).some(([k,v])=>!allowed.has(k) || !clean(v) || !v.trim())) fail('Only configured editable fields with non-empty text may be saved.');
    const changes = Object.fromEntries(Object.entries(args.changes).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,v.trim()]));
    const fingerprint = hash(JSON.stringify([args.version,changes]));
    const previous = this.db.prepare('SELECT value FROM customer_changes WHERE call_id=?').get(call.call_id);
    if (previous) { const receipt=JSON.parse(previous.value); if (receipt.fingerprint !== fingerprint) fail('One combined customer change is allowed per call. This call already saved different changes.',409); return receipt.result; }
    if ((record?.version || 0) !== args.version) fail('The customer record changed. Read it again and reconfirm the changes.',409);
    if (!record && (access.value.mode !== 'new' || !profile.customerCreateEnabled)) fail('This call cannot create a customer.',403);
    if (!record && this.db.prepare('SELECT 1 FROM customer_records WHERE line_id=? AND phone=?').get(profile.id,access.value.phone)) fail('A matching contact already exists. Ask the team to resolve it.',409);
    if (!record && this.count(profile.id)>=2000) fail('The customer store is full. Ask the team for help.',409);
    const result = {status:record ? 'updated' : 'created',customerReference:access.reference,version:args.version+1};
    const value = {...(record?.value || {source:'Verified caller creation'}),fields:{...(record?.value.fields || {}),...changes},updatedAt:new Date(this.now()).toISOString()};
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (record) this.db.prepare('UPDATE customer_records SET version=?,value=? WHERE line_id=? AND reference=? AND version=?').run(result.version,JSON.stringify(value),profile.id,access.reference,args.version);
      else this.db.prepare('INSERT INTO customer_records(line_id,reference,phone,version,value,customer_key) VALUES(?,?,?,?,?,?)').run(profile.id,access.reference,access.value.phone,1,JSON.stringify(value),randomUUID());
      result.customerKey=this.record(profile.id,access.reference).customer_key;
      this.audit(profile.id,access.reference,call.call_id,{kind:result.status, fingerprint,before:Object.fromEntries(Object.keys(changes).map(k=>[k,record?.value.fields[k] ?? null])),changes,result});
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return result;
  }
  bookingContext(call) {
    const {profile,access,record} = this.verified(call);
    if (!record) fail('Create the agreed customer record before booking.',409);
    return {kind:'client',lineId:profile.id,customerId:access.reference};
  }
  endCall(callId) { this.db.prepare("UPDATE customer_access SET status=CASE WHEN status IN ('verified','verified_ended') THEN 'verified_ended' ELSE 'ended' END,token_hash=NULL WHERE call_id=?").run(callId); }
}
