import { escalationForCall, escalationLabels, hasTransferRoute } from './escalation.mjs';

const e164 = /^\+[1-9]\d{7,14}$/;
const messageId = /^SM[0-9a-f]{32}$/i;
// shortcut: UK mobile ranges and North American numbers only; review routing before adding destinations.
export const supportedNumber = number => /^\+447[1-5789]\d{8}$/.test(number) || /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(number);
const clean = (value, limit) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : '';
const state = status => ({accepted:'accepted', queued:'accepted', sending:'accepted', sent:'sent', delivered:'delivered', failed:'failed', undelivered:'failed', canceled:'failed'})[status];

export class TwilioSms {
  constructor({accountSid = '', authToken = '', fromNumber = '', fetchImpl = fetch} = {}) {
    this.accountSid = accountSid; this.authToken = authToken; this.fromNumber = fromNumber; this.fetch = fetchImpl;
  }
  get configured() { return /^AC[0-9a-f]{32}$/i.test(this.accountSid) && Boolean(this.authToken) && e164.test(this.fromNumber); }
  async request(id, body) {
    if (!this.configured) throw Object.assign(new Error('Connect an SMS sender first.'), {definite:true});
    if (id && !messageId.test(id)) throw new Error('Invalid SMS reference.');
    let response;
    try {
      response = await this.fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Messages${id ? `/${id}` : ''}.json`, {
        method: id ? 'GET' : 'POST', redirect:'error', signal:AbortSignal.timeout(15000),
        headers:{Authorization:`Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString('base64')}`, ...(id ? {} : {'Content-Type':'application/x-www-form-urlencoded'})},
        ...(id ? {} : {body:new URLSearchParams(body).toString()}),
      });
      if (!response.ok) throw Object.assign(new Error(`Twilio rejected the request (HTTP ${response.status}).`), {definite:response.status >= 400 && response.status < 500});
      const result = await response.json();
      if (!messageId.test(result.sid) || !state(result.status) || (id && result.sid !== id)) throw new Error('Twilio returned an unreadable message status.');
      return {providerId:result.sid, status:state(result.status)};
    } catch (error) {
      if (error.definite !== undefined) throw error;
      throw new Error('Twilio did not return a reliable result. Check the provider before sending again.');
    }
  }
  send(to, body) {
    if (!supportedNumber(to) || typeof body !== 'string' || !body || body.length > 1000) throw Object.assign(new Error('Invalid SMS destination or summary.'), {definite:true});
    return this.request(null, {To:to, From:this.fromNumber, Body:body, ValidityPeriod:'300'});
  }
  delivery(id) { return this.request(id); }
}

export function summaryText(call, profile, appointment, jobs = []) {
  const fields = call.analysis?.custom_analysis_data || {};
  const topic = clean(fields.sms_topic, 200);
  // Do not turn model-written outcomes, links or quoted prices into customer confirmations.
  const safeTopic = topic && !/https?:|www\.|@|[£$€]|\b(?:confirmed|confirmation|booked|reserved|guaranteed|paid|payment|password|pin|code)\b/i.test(topic);
  const parts = [`${clean(profile.businessName, 80) || 'Your call'}: Thanks for calling.`, ...(safeTopic ? [`You asked about: ${topic.replace(/[.!?]+$/, '')}.`] : [])];
  const bookings = [...(appointment ? [{...appointment, reference:appointment.eventId}] : []), ...jobs.filter(job => job.bookingCallId === call.id).map(job => ({...job, service:job.title}))];
  for (const booking of bookings) {
    if (booking.status === 'confirmed') {
      const time = new Intl.DateTimeFormat('en-GB', {timeZone:booking.timezone || profile.timezone, day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit', timeZoneName:'short'}).format(new Date(booking.start));
      parts.push(`Confirmed: ${clean(booking.service, 80)}, ${time}. Ref: ${clean(booking.reference, 100)}.`);
    } else parts.push('Booking not confirmed: the team must check the result.');
  }
  if (!bookings.length) parts.push(fields.sms_follow_up === true ? 'Your request is available for the team to review. Any appointment, quote or callback time still needs confirmation.' : 'No appointment was booked on this call.');
  parts.push('For help, please call the business. Reply STOP to unsubscribe.');
  return parts.join('\n');
}

// Durable one-message-per-call outbox: claims before sending, polls receipts and never resends an uncertain attempt.
export class Outbox {
  constructor({db, sender, now = Date.now, table, linkedToCall = true}) {
    if (!/^[a-z_]+$/.test(table)) throw new Error('Invalid outbox table.');
    this.db = db; this.sender = sender; this.now = now; this.table = table;
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (call_id TEXT PRIMARY KEY${linkedToCall ? ' REFERENCES calls(id)' : ''}, status TEXT NOT NULL, next_check INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ${table}_due ON ${table}(status,next_check);`);
    // A process may stop after provider acceptance but before saving the receipt; never resend that attempt.
    for (const row of db.prepare(`SELECT value FROM ${table} WHERE status='sending'`).all()) this.write({...JSON.parse(row.value), status:'unknown', reason:'Sending was interrupted. Check Twilio before attempting any manual follow-up.'});
  }
  get(callId) { const row = this.db.prepare(`SELECT value FROM ${this.table} WHERE call_id=?`).get(callId); return row ? JSON.parse(row.value) : null; }
  write(item, nextCheck = 0) {
    const value = {...item, updatedAt:new Date(this.now()).toISOString()};
    this.db.prepare(`UPDATE ${this.table} SET status=?, next_check=?, value=? WHERE call_id=?`).run(value.status, nextCheck, JSON.stringify(value), value.callId);
    return value;
  }
  insert(item) {
    this.db.prepare(`INSERT OR IGNORE INTO ${this.table}(call_id,status,next_check,value) VALUES(?,?,0,?)`).run(item.callId,item.status,JSON.stringify(item));
    return this.get(item.callId);
  }
  async process() {
    if (!this.sender.configured) return;
    const rows = this.db.prepare(`SELECT value FROM ${this.table} WHERE status IN ('pending','accepted','sent') AND next_check<=? ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END, rowid LIMIT 10`).all(this.now());
    for (const row of rows) {
      if (this.stopped) break;
      let item = JSON.parse(row.value);
      const age = this.now() - Date.parse(item.createdAt);
      if (item.status === 'pending') {
        if (!Number.isFinite(Date.parse(item.expiresAt)) || this.now() >= Date.parse(item.expiresAt)) { this.write({...item,status:'skipped',reason:'The queued summary expired. No delayed text was sent.'}); continue; }
        const blocked = this.beforeSend?.(item);
        if (typeof blocked === 'number') { this.write(item,blocked); continue; }
        if (blocked) { this.write({...item,status:'skipped',reason:blocked}); continue; }
        const claimed = this.db.prepare(`UPDATE ${this.table} SET status='sending' WHERE call_id=? AND status='pending'`).run(item.callId);
        if (!claimed.changes) continue;
        item = this.write({...item,status:'sending',reason:'Sending to the SMS provider.'});
        try {
          const receipt = await this.sender.send(item.to,item.body);
          this.write({...item,...receipt,reason:receipt.status === 'delivered' ? 'Delivery confirmed by the provider.' : receipt.status === 'failed' ? 'The provider could not deliver the message.' : 'Accepted by the provider; delivery is not yet confirmed.'}, this.now()+30000);
        } catch (error) {
          this.write({...item,status:error.definite ? 'failed' : 'unknown',reason:error.definite ? 'The SMS provider rejected this message. Check the sender configuration and provider logs.' : 'Sending result is uncertain. Check Twilio; this message will not be sent again automatically.'});
        }
      } else if (age > 24 * 3600000) this.write({...item,status:'unknown',reason:'No delivery confirmation was available after 24 hours. Check Twilio.'});
      else {
        try {
          const receipt = await this.sender.delivery(item.providerId);
          this.write({...item,...receipt,reason:receipt.status === 'delivered' ? 'Delivery confirmed by the provider.' : receipt.status === 'failed' ? 'The provider could not deliver the message.' : 'Provider has the message; delivery is not yet confirmed.'}, this.now()+60000);
        } catch { this.write(item,this.now()+60000); }
      }
    }
  }
  run() {
    if (this.running) return this.running;
    this.running = this.process().finally(() => { this.running = null; });
    return this.running;
  }
  start() {
    if (this.timer || !this.sender.configured) return;
    this.stopped = false;
    this.timer = setInterval(() => { this.run().catch(() => {}); }, 5000);
    this.timer.unref();
  }
  async stop() { this.stopped = true; clearInterval(this.timer); this.timer = null; await this.running; }
}

export class SmsService extends Outbox {
  constructor({db, sender, booking, approvedJobs, automaticTestNumber = '', now = Date.now}) {
    if (automaticTestNumber && !supportedNumber(automaticTestNumber)) throw new Error('SMS_AUTOMATIC_TEST_NUMBER must be a supported international mobile number.');
    super({db, sender, now, table:'sms_outbox'});
    this.booking = booking; this.approvedJobs = approvedJobs;
    this.automaticTestNumber = automaticTestNumber;
  }
  enqueue(call, profile) {
    if (!call || call.status !== 'analysed' || profile?.smsEnabled !== true) return null;
    const previous = this.get(call.id);
    if (previous) return previous;
    const fields = call.analysis?.custom_analysis_data || {};
    // shortcut: one owner-authorised test mobile; use recorded per-caller consent before expanding automatic summaries.
    const automatic = Boolean(!profile.companyId && this.automaticTestNumber && call.fromNumber === this.automaticTestNumber);
    const to = automatic ? call.fromNumber : typeof fields.sms_number === 'string' ? fields.sms_number.trim() : '';
    let reason = '';
    if (call.callType !== 'phone_call' || call.direction !== 'inbound') reason = 'Only incoming telephone calls can send a summary. Browser tests never text.';
    else if (fields.sms_opt_out === true) reason = 'The caller declined a summary text.';
    else if (!automatic && fields.sms_consent !== true) reason = 'The caller did not give explicit final permission for a text.';
    else if (!e164.test(to) || to !== call.fromNumber || !supportedNumber(to)) reason = 'The confirmed SMS number must match the incoming UK mobile or North American number.';
    else if (!this.sender.configured) reason = 'The SMS sender is not connected. No text was sent.';
    else if (!Number.isFinite(Date.parse(call.endedAt)) || this.now() - Date.parse(call.endedAt) > 15 * 60000 || Date.parse(call.endedAt) > this.now() + 60000) reason = 'The call is too old or has no verified end time. No delayed text was sent.';
    const body = reason ? '' : summaryText(call, profile, this.booking.getBooking(call.id), this.approvedJobs.getForCall(call.id));
    if (body.length > 1000) reason = 'The summary is too long. Review this call manually.';
    const item = {callId:call.id, status:reason ? 'skipped' : 'pending', reason:reason || (automatic ? 'Waiting to send the pre-authorised test summary.' : 'Waiting to send the caller-approved summary.'), to:reason ? '' : to, body:reason ? '' : body, providerId:null, expiresAt:reason ? null : new Date(Date.parse(call.endedAt)+15*60000).toISOString(), createdAt:new Date(this.now()).toISOString(), updatedAt:new Date(this.now()).toISOString()};
    return this.insert(item);
  }
}

const outcomeValue = value => typeof value === 'string' && ['resolved', 'needs_callback', 'spam'].includes(value.trim().toLowerCase()) ? value.trim().toLowerCase() : '';

// Text for the business owner, not the caller. Fields are AI-extracted, so they are labelled as unverified.
export function ownerAlertText(call, profile, baseUrl = '') {
  const fields = call.analysis?.custom_analysis_data || {};
  const name = clean(fields.caller_name, 60);
  const givenValue = clean(fields.callback_number, 20);
  const given = e164.test(givenValue) ? givenValue : '';
  const incoming = e164.test(call.fromNumber || '') ? call.fromNumber : '';
  const request = clean(fields.request, 160) || clean(call.analysis?.call_summary, 160);
  const missing = ['caller_name', 'callback_number', 'request'].filter(key => !clean(fields[key], 10));
  const escalation = escalationForCall(fields, profile);
  const parts = [`${clean(profile.name || profile.businessName, 60) || 'Switchboard'}: ${escalation?.urgent ? 'URGENT: ' : ''}new call needs follow-up.`,
    `${name || 'Name not given'} · ${incoming ? `Call ${incoming}` : given ? `Call ${given}` : 'No callable number'}${incoming && given && given !== incoming ? ` (gave ${given})` : ''}`,
    request ? `Request: ${request}` : 'Request unclear: the caller may have hung up. Check the transcript.'];
  if (escalation) parts.push(`Escalation: ${escalationLabels[escalation.trigger]}.`);
  if (missing.length && request) parts.push(`Not captured: ${missing.map(key => key.replace('_', ' ')).join(', ')}.`);
  parts.push(`AI summary, unverified.${baseUrl ? ` ${baseUrl}/` : ''}`);
  parts.push('Reply STOP to unsubscribe.');
  return parts.join('\n');
}

export class OwnerAlertService extends Outbox {
  constructor({db, sender, baseUrl = '', now = Date.now}) {
    super({db, sender, now, table:'owner_alert_outbox'});
    this.baseUrl = baseUrl;
  }
  enqueue(call, profile) {
    if (!call || call.status !== 'analysed' || !profile?.ownerAlertNumber) return null;
    const previous = this.get(call.id);
    if (previous) return previous;
    const fields = call.analysis?.custom_analysis_data || {};
    const outcome = outcomeValue(fields.call_outcome);
    const urgent = escalationForCall(fields, profile)?.urgent;
    const callable = e164.test(call.fromNumber || '') || e164.test(clean(fields.callback_number, 20));
    const to = profile.ownerAlertNumber;
    let reason = '';
    if (call.callType !== 'phone_call' || call.direction !== 'inbound') reason = 'Only incoming telephone calls alert the owner. Browser tests never text.';
    else if (!urgent && call.disconnectionReason === 'call_transfer') reason = 'The call was transferred to the team, so no after-call alert was needed.';
    else if (!urgent && outcome === 'resolved') reason = 'The AI recorded this call as resolved, so no owner alert was needed.';
    else if (!urgent && outcome === 'spam') reason = 'The AI recorded this call as spam or a wrong number, so no owner alert was sent.';
    else if (!callable && !clean(fields.request, 10)) reason = 'Withheld caller with no captured request. Nothing actionable to alert.';
    else if (!supportedNumber(to)) reason = 'The owner alert number must be a UK mobile or North American number.';
    else if (!this.sender.configured) reason = 'The SMS sender is not connected. No owner alert was sent.';
    else if (!Number.isFinite(Date.parse(call.endedAt)) || this.now() - Date.parse(call.endedAt) > 60 * 60000 || Date.parse(call.endedAt) > this.now() + 60000) reason = 'The call is too old or has no verified end time. No delayed alert was sent.';
    const body = reason ? '' : ownerAlertText(call, profile, this.baseUrl);
    if (body.length > 1000) reason = 'The alert is too long. Review this call manually.';
    const now = new Date(this.now()).toISOString();
    return this.insert({callId:call.id, kind:'owner_alert', status:reason ? 'skipped' : 'pending', reason:reason || 'Waiting to alert the business owner.', to:reason ? '' : to, body:reason ? '' : body, providerId:null,
      expiresAt:reason ? null : new Date(Date.parse(call.endedAt)+60*60000).toISOString(), createdAt:now, updatedAt:now});
  }
}

// Who receives a handoff note: the owner alert mobile, or the transfer number itself when it can receive texts.
export function handoffRecipient(profile) {
  if (!hasTransferRoute(profile)) return '';
  if (profile.ownerAlertNumber && supportedNumber(profile.ownerAlertNumber)) return profile.ownerAlertNumber;
  return supportedNumber(profile.escalationPhone) ? profile.escalationPhone : '';
}

export function handoffText(profile, {callerName = '', request = '', stepsTaken = '', fromNumber = ''} = {}) {
  const name = clean(callerName, 60), need = clean(request, 160), steps = clean(stepsTaken, 160);
  return [`${clean(profile.name || profile.businessName, 60) || 'Switchboard'}: caller requested a transfer to the team.`,
    `${name || 'Name not given'} · ${e164.test(fromNumber) ? fromNumber : 'Number withheld'}`,
    need ? `Request: ${need}` : 'Request not captured.',
    ...(steps ? [`Already covered: ${steps}`] : []),
    'AI summary, unverified. Connection is not yet confirmed; check the call outcome before following up.',
    'Reply STOP to unsubscribe.'].join('\n');
}

// One immediate note per call, sent while the caller is being transferred.
export class HandoffNoteService extends Outbox {
  // In-call notes can arrive before the call_started webhook, so this table does not reference calls.
  constructor({db, sender, now = Date.now}) { super({db, sender, now, table:'handoff_outbox', linkedToCall:false}); }
  enqueue({callId, fromNumber, profile, args}) {
    const previous = this.get(callId);
    if (previous) return previous;
    const to = handoffRecipient(profile);
    let reason = '';
    if (!to) reason = 'No mobile is configured to receive handoff notes.';
    else if (!this.sender.configured) reason = 'The SMS sender is not connected. No handoff note was sent.';
    const body = reason ? '' : handoffText(profile, {...args, fromNumber});
    const now = new Date(this.now()).toISOString();
    return this.insert({callId, kind:'handoff_note', status:reason ? 'skipped' : 'pending', reason:reason || 'Sending the handoff note.', to:reason ? '' : to, body, providerId:null,
      expiresAt:reason ? null : new Date(this.now() + 5 * 60000).toISOString(), createdAt:now, updatedAt:now});
  }
}
