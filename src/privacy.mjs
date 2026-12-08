import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {AppError} from './validation.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const fail=(status,message)=>{throw new AppError(status,message);};
const value=row=>row?.value ? JSON.parse(row.value) : {};
const day=86400000;
const lineTables=['operation_notification_settings','email_outbox','calls','customer_records','customer_access','customer_changes','workspace_requests','brain_entries','brain_history','brain_observations','approved_jobs','demo_sessions','hvac_record_updates','hvac_booking_links','operation_alerts','operation_alert_audit','operation_failures','operation_observations','source_connections'];
const relatedTables=['operation_notification_outbox','job_reviews','sms_outbox','owner_alert_outbox','handoff_outbox','calendar_offers','calendar_bookings','source_records','source_read_receipts','source_write_receipts','approved_job_offers','approved_job_bookings','approved_job_reservations','booking_agent_settings','microsoft_booking_attempts'];
const knownTables=new Set([...lineTables,...relatedTables,'lines','deployments','companies','company_users','company_invites','company_sessions','company_login_attempts','account_mfa','mfa_pending','mfa_recovery','mfa_challenges','line_routing','routing_operations','routing_audit','google_mail_company_connections','google_mail_connection','microsoft_mail_company_connections','microsoft_mail_connection','google_company_connections','google_connection','microsoft_company_connections','microsoft_connection','privacy_deleted_calls','privacy_purges']);
const deletionOrder=['operation_notification_outbox','email_outbox','operation_alert_audit','operation_alerts','operation_failures','brain_history','brain_entries','brain_observations','source_read_receipts','source_write_receipts','source_records','customer_changes','customer_access','demo_sessions','hvac_record_updates','hvac_booking_links','sms_outbox','owner_alert_outbox','handoff_outbox','job_reviews','calendar_offers','microsoft_booking_attempts','calendar_bookings','workspace_requests','calls','customer_records'];

// Manual, previewed local deletion only. Provider deletion and backup expiry are separate operations.
export class PrivacyService {
  constructor({store,now=Date.now}) {
    Object.assign(this,{store,db:store.db,now});this.plans=new Map();
    this.db.exec(`CREATE TABLE IF NOT EXISTS privacy_deleted_calls (call_hash TEXT PRIMARY KEY,line_id TEXT NOT NULL,deleted_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS privacy_purges (id INTEGER PRIMARY KEY,line_id TEXT NOT NULL,actor_id TEXT NOT NULL,created_at INTEGER NOT NULL,value TEXT NOT NULL);`);
  }
  owner(lineId,principal) {
    const line=this.store.line(lineId);
    if(principal?.role==='admin')return {line,actor:principal.userId || 'operator'};
    if(principal?.role!=='company' || !principal.userId || !principal.companyId || line.companyId!==principal.companyId || !this.db.prepare('SELECT 1 FROM company_users WHERE id=? AND company_id=?').get(principal.userId,principal.companyId))fail(404,'Phone line not found.');
    // Company accounts are owner-only today. Extend this check before adding staff roles.
    return {line,actor:principal.userId};
  }
  isDeletedCall(callId) {return typeof callId==='string' && Boolean(this.db.prepare('SELECT 1 FROM privacy_deleted_calls WHERE call_hash=?').get(hash(callId)));}
  tables() {return new Set(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row=>row.name));}
  snapshot(lineId) {
    const tables=this.tables(),rows={},read=(table,condition='',args=[])=>tables.has(table) ? this.db.prepare(`SELECT rowid AS _rowid,* FROM ${table}${condition ? ' WHERE '+condition : ''} ORDER BY rowid`).all(...args) : [];
    const unsupported=[...tables].filter(table=>!knownTables.has(table) && this.db.prepare(`PRAGMA table_info("${table.replaceAll('"','""')}")`).all().some(column=>['line_id','call_id','customer_reference'].includes(column.name)));
    for(const table of lineTables)rows[table]=read(table,'line_id=?',[lineId]);
    const callIds=new Set([...rows.calls.map(row=>row.id),...rows.customer_access.map(row=>row.call_id),...rows.workspace_requests.map(row=>row.call_id).filter(Boolean)]);
    const bookingKeys=new Set([...callIds,...rows.workspace_requests.map(row=>value(row).bookingKey || row.call_id || `request:${row.id}`)]),connectionIds=new Set(rows.source_connections.map(row=>row.id)),jobIds=new Set(rows.approved_jobs.map(row=>row.id));
    const agents=new Set(read('deployments','line_id=?',[lineId]).map(row=>row.agent_id));
    for(const table of relatedTables) {
      rows[table]=read(table).filter(row=>table==='booking_agent_settings' ? agents.has(row.agent_id)
        : table==='operation_notification_outbox' ? value(row).lineId===lineId
        : table==='microsoft_booking_attempts' ? false
        : table.startsWith('source_') ? connectionIds.has(row.connection_id)
        : table.startsWith('approved_job_') ? jobIds.has(row.job_id) || callIds.has(row.call_id) || callIds.has(row.booking_call_id)
        : table==='calendar_bookings' ? bookingKeys.has(row.call_id) || value(row).customer?.lineId===lineId
        : bookingKeys.has(row.call_id));
    }
    const bookings=rows.calendar_bookings.map(value),companyId=this.store.line(lineId).companyId || 'legacy';
    rows.microsoft_booking_attempts=read('microsoft_booking_attempts').filter(row=>row.company_id===companyId && bookings.some(booking=>booking.calendarId===row.calendar_id && booking.eventId===row.booking_id));
    return {line:this.store.line(lineId),rows,unsupported};
  }
  inventory(lineId,principal) {
    this.owner(lineId,principal);const snapshot=this.snapshot(lineId);
    return {lineId,automaticDeletion:false,counts:Object.fromEntries(Object.entries(snapshot.rows).map(([table,rows])=>[table,rows.length])),unsupportedTables:snapshot.unsupported,
      limits:['This inventory covers structured local records, not a complete subject-access search.','Provider recordings/transcripts, delivered messages, external calendars/CRMs, exports and backups require separate review.','Unlinked handoff records, manually copied notes and business/agent configuration may contain personal information and require manual review.'],
      history:this.db.prepare('SELECT created_at,value FROM privacy_purges WHERE line_id=? ORDER BY id DESC LIMIT 20').all(lineId).map(row=>({at:new Date(row.created_at).toISOString(),...value(row)}))};
  }
  build(lineId,input,asOf) {
    if(!input || !Number.isInteger(input.retentionDays) || input.retentionDays<1 || input.retentionDays>3650 || (input.customerReferences!==undefined && (!Array.isArray(input.customerReferences) || input.customerReferences.length>100 || input.customerReferences.some(ref=>typeof ref!=='string' || !ref || ref.length>100))))fail(400,'Choose 1–3650 retention days and at most 100 explicit customer references.');
    const snapshot=this.snapshot(lineId),{rows}=snapshot,refs=new Set(input.customerReferences || []),cutoff=asOf-input.retentionDays*day,mode=refs.size ? 'customers' : 'retention';
    if(snapshot.unsupported.length)fail(409,'A new data table needs a privacy review before deletion is available.');
    const customers=rows.customer_records.filter(row=>refs.has(row.reference));
    if(customers.length!==refs.size)fail(404,'A selected customer was not found on this line.');
    if(refs.size && (rows.source_connections.length || snapshot.line.demoDataset))fail(409,'Delete external or specialist customer records through a separately reviewed source-system process.');
    const customerCalls=new Set(rows.customer_access.filter(row=>refs.has(row.reference)).map(row=>row.call_id));
    for(const row of rows.customer_changes)if(refs.has(row.reference)){if(row.call_id)customerCalls.add(row.call_id);if(value(row).callId)customerCalls.add(value(row).callId);}
    for(const row of rows.workspace_requests)if(refs.has(row.customer_reference) && row.call_id)customerCalls.add(row.call_id);
    for(const row of rows.calendar_bookings)if(refs.has(value(row).customer?.customerId))customerCalls.add(row.call_id);
    const candidateCalls=rows.calls.filter(row=>customerCalls.has(row.id) || (mode==='retention' && Number.isFinite(Date.parse(value(row).endedAt)) && Date.parse(value(row).endedAt)<cutoff));
    const blocked=[],selectedCalls=new Set(),candidateIds=new Set(candidateCalls.map(row=>row.id));
    const activeRequest=row=>value(row).status!=='done' || value(row).callbackStatus==='pending';
    const protectedBooking=row=>value(row).status!=='confirmed' || value(row).needsReview || row.end>asOf;
    const blockedKey=key=>{
      if(rows.calendar_bookings.some(row=>row.call_id===key && protectedBooking(row)))return 'future_or_uncertain_booking';
      if(rows.operation_notification_outbox.some(row=>row.status==='sending' && (rows.operation_alerts.some(alert=>alert.id===value(row).alertId && value(alert).callId===key) || rows.workspace_requests.some(request=>request.id===value(row).requestId && (request.call_id===key || value(request).bookingKey===key)))))return 'notification_send_in_progress';
      if(rows.calendar_offers.some(row=>row.call_id===key && row.expires>asOf))return 'active_booking_offer';
      if(['sms_outbox','owner_alert_outbox','handoff_outbox'].some(table=>rows[table].some(row=>row.call_id===key && ['requested','pending','sending','accepted','sent','unknown'].includes(row.status))))return 'message_delivery_incomplete';
      if(rows.email_outbox.some(row=>row.call_id===key && ['requested','pending','sending','unknown'].includes(row.status)))return 'email_delivery_incomplete';
      if(rows.source_write_receipts.some(row=>row.call_id===key && ['checking','dispatching','unknown'].includes(row.state)))return 'crm_write_unresolved';
      if(rows.customer_access.some(row=>row.call_id===key && ['pending','verified'].includes(row.status) && row.expires>asOf))return 'active_customer_access';
      if(rows.approved_jobs.some(row=>row.source_call_id===key) || rows.approved_job_bookings.some(row=>row.booking_call_id===key) || rows.approved_job_offers.some(row=>row.call_id===key))return 'approved_job_requires_review';
      const notes=rows.brain_entries.filter(row=>value(row).observationId===key);
      if(notes.some(note=>rows.booking_agent_settings.some(row=>row.value.includes(note.id))))return 'brain_note_in_agent_snapshot';
      return '';
    };
    for(const row of candidateCalls) {
      const call=value(row),requests=rows.workspace_requests.filter(request=>request.call_id===row.id),reason=!call.endedAt || row.rank<2 ? 'call_not_finished' : requests.some(activeRequest) ? 'request_still_open' : requests.map(request=>blockedKey(value(request).bookingKey || row.id)).find(Boolean) || blockedKey(row.id);
      if(reason)blocked.push({kind:'call',id:row.id,reason});else selectedCalls.add(row.id);
    }
    const selectedRequests=new Set();
    for(const row of rows.workspace_requests) {
      const request=value(row),key=request.bookingKey || row.call_id || `request:${row.id}`;
      if(!refs.has(row.customer_reference) && !selectedCalls.has(row.call_id) && !(mode==='retention' && request.status==='done' && Number.isFinite(Date.parse(request.updatedAt)) && Date.parse(request.updatedAt)<cutoff))continue;
      const reason=activeRequest(row) ? 'request_still_open' : row.call_id && !selectedCalls.has(row.call_id) ? 'linked_call_retained' : blockedKey(key);
      if(reason)blocked.push({kind:'request',id:row.id,reason});else selectedRequests.add(row.id);
    }
    const customerBlocks=customers.filter(customer=>rows.workspace_requests.some(row=>row.customer_reference===customer.reference && !selectedRequests.has(row.id)) || rows.customer_access.some(row=>row.reference===customer.reference && !selectedCalls.has(row.call_id)) || rows.calendar_bookings.some(row=>value(row).customer?.customerId===customer.reference && blockedKey(row.call_id)) || rows.approved_jobs.some(row=>value(row).callbackNumber===customer.phone) || [...customerCalls].some(id=>candidateIds.has(id) && !selectedCalls.has(id)));
    for(const customer of customerBlocks)blocked.push({kind:'customer',id:customer.reference,reason:'linked_activity_requires_review'});
    const keys=new Set([...selectedCalls,...rows.workspace_requests.filter(row=>selectedRequests.has(row.id)).map(row=>value(row).bookingKey || row.call_id || `request:${row.id}`)]);
    for(const row of rows.calendar_bookings)if(refs.has(value(row).customer?.customerId) && !protectedBooking(row))keys.add(row.call_id);
    const notes=new Set(rows.brain_entries.filter(row=>keys.has(value(row).observationId)).map(row=>row.id)),alerts=new Set(rows.operation_alerts.filter(row=>keys.has(value(row).callId)).map(row=>row.id));
    const removals={};
    for(const table of deletionOrder)removals[table]=rows[table].filter(row=>{
      if(table==='operation_notification_outbox')return alerts.has(value(row).alertId) || selectedRequests.has(value(row).requestId);
      if(table==='calls')return selectedCalls.has(row.id);
      if(table==='customer_records')return refs.has(row.reference);
      if(table==='workspace_requests')return selectedRequests.has(row.id);
      if(table==='brain_entries')return notes.has(row.id);
      if(table==='brain_history')return notes.has(row.entry_id);
      if(table==='operation_alerts')return alerts.has(row.id);
      if(table==='operation_alert_audit')return alerts.has(row.alert_id);
      if(table==='operation_failures')return keys.has(row.call_id) || [...keys].some(key=>hash(key)===row.event_key);
      if(table==='microsoft_booking_attempts')return rows.calendar_bookings.some(booking=>keys.has(booking.call_id) && value(booking).calendarProvider==='microsoft' && value(booking).calendarId===row.calendar_id && value(booking).eventId===row.booking_id);
      if(table==='source_records')return refs.has(row.reference);
      if(['customer_access','customer_changes','source_read_receipts','source_write_receipts'].includes(table))return refs.has(row.reference) || keys.has(row.call_id) || (table==='customer_changes' && keys.has(value(row).callId));
      return keys.has(row.call_id);
    });
    return {snapshot,removals,keys,blocked,mode,canExecute:!customerBlocks.length,cutoff:new Date(cutoff).toISOString()};
  }
  preview(lineId,input,principal) {
    const {actor}=this.owner(lineId,principal),asOf=this.now(),plan=this.build(lineId,input,asOf),planToken=randomBytes(32).toString('hex');
    for(const [token,stored] of this.plans)if(stored.expiresAt<=asOf)this.plans.delete(token);
    if(this.plans.size>=100)fail(429,'Too many deletion previews. Wait for an earlier preview to expire.');
    const counts=Object.fromEntries(Object.entries(plan.removals).filter(([,rows])=>rows.length).map(([table,rows])=>[table,rows.length]));
    const externalRequired=['Retell recordings/transcripts and provider call logs','Twilio messages, email-provider sent items and recipient copies','Google/Microsoft calendar events (local deletion does not cancel them)','CRM source copies, exported files, manual notes, logs and backups'];
    const result={planToken,lineId,mode:plan.mode,expiresAt:new Date(asOf+10*60000).toISOString(),retentionDays:plan.mode==='retention' ? input.retentionDays : null,cutoff:plan.mode==='retention' ? plan.cutoff : null,counts,blocked:plan.blocked,canExecute:plan.canExecute && Object.values(counts).some(Boolean),externalRequired,
      scope:'Structured local records only; external and unlinked copies are not erased by this action.'};
    this.plans.set(hash(planToken),{lineId,actor,input:structuredClone(input),asOf,expiresAt:asOf+10*60000,fingerprint:hash(JSON.stringify(plan.snapshot)),result});
    return result;
  }
  execute(lineId,input,principal) {
    const {actor}=this.owner(lineId,principal);
    if(input?.confirmed!==true || typeof input.planToken!=='string' || !/^[a-f0-9]{64}$/.test(input.planToken))fail(400,'Explicitly confirm a current deletion preview.');
    const token=hash(input.planToken),stored=this.plans.get(token);
    if(!stored || stored.lineId!==lineId || stored.actor!==actor || stored.expiresAt<=this.now())fail(409,'This deletion preview expired or belongs to another owner. Create a new preview.');
    if(!stored.result.canExecute)fail(409,'This preview contains no safe deletion. Resolve the listed blockers first.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const plan=this.build(lineId,stored.input,stored.asOf),fingerprint=hash(JSON.stringify(plan.snapshot));
      if(!timingSafeEqual(Buffer.from(fingerprint),Buffer.from(stored.fingerprint)))fail(409,'The line data changed after preview. Review a new deletion preview.');
      for(const key of plan.keys)this.db.prepare('INSERT OR IGNORE INTO privacy_deleted_calls VALUES(?,?,?)').run(hash(key),lineId,this.now());
      for(const table of deletionOrder)for(const row of plan.removals[table])this.db.prepare(`DELETE FROM ${table} WHERE rowid=?`).run(row._rowid);
      if(plan.removals.brain_entries.length){const line=this.store.line(lineId);this.store.write({...line,brainRevision:(line.brainRevision || 0)+1,revision:line.revision+1,updatedAt:new Date(this.now()).toISOString()});}
      const receipt={counts:stored.result.counts,mode:stored.result.mode,retentionDays:stored.result.retentionDays,scope:stored.result.scope,externalDeletionComplete:false};
      this.db.prepare('INSERT INTO privacy_purges(line_id,actor_id,created_at,value) VALUES(?,?,?,?)').run(lineId,actor,this.now(),JSON.stringify(receipt));
      this.db.exec('COMMIT');this.plans.delete(token);
      return {...receipt,externalRequired:stored.result.externalRequired,deletedAt:new Date(this.now()).toISOString()};
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
}
