import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './validation.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const DAY = 86400000;
const MINUTE = 60000;
const overlap = (start, end, other) => start < other.end && end > other.start;

export class GoogleCalendar {
  constructor({ clientId = '', clientSecret = '', getRefreshToken = async () => '', fetchImpl = fetch } = {}) {
    Object.assign(this, { clientId, clientSecret, getRefreshToken, fetch: fetchImpl });
    this.token = null;
  }
  get configured() { return Boolean(this.clientId && this.clientSecret); }
  async accessToken() {
    const refresh = await this.getRefreshToken();
    if (!this.configured || !refresh) throw new AppError(503, 'Connect Google Calendar before enabling bookings.');
    if (this.token?.refresh === refresh && this.token.expires > Date.now() + 60000) return this.token.value;
    let response;
    try {
      response = await this.fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, refresh_token: refresh, grant_type: 'refresh_token' }).toString(),
        signal: AbortSignal.timeout(5000), redirect: 'error',
      });
    } catch { throw new AppError(502, 'Google Calendar authentication could not be reached.'); }
    if (!response.ok) throw new AppError(502, 'Google Calendar authorization failed. Reconnect the account.');
    let data;
    try { data = await response.json(); } catch { throw new AppError(502, 'Google returned an unreadable authorization response.'); }
    if (typeof data.access_token !== 'string' || !data.access_token || !Number.isFinite(data.expires_in) || data.expires_in <= 0)
      throw new AppError(502, 'Google returned an invalid authorization response.');
    this.token = { value: data.access_token, refresh, expires: Date.now() + Math.min(data.expires_in, 3600) * 1000 };
    return this.token.value;
  }
  async request(method, path, body, { allow404 = false } = {}) {
    const token = await this.accessToken();
    let response;
    try {
      response = await this.fetch(`https://www.googleapis.com/calendar/v3${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(7000), redirect: 'error',
      });
    } catch { throw new AppError(502, 'Google Calendar could not be reached. The result may need checking.'); }
    if (allow404 && response.status === 404) return null;
    if (!response.ok) {
      if (response.status === 401) this.token = null;
      const error = new AppError(502, `Google Calendar rejected the request (HTTP ${response.status}).`);
      error.googleStatus = response.status;
      throw error;
    }
    try { return await response.json(); } catch { throw new AppError(502, 'Google Calendar returned an unreadable response.'); }
  }
  async listCalendars() {
    const calendars = [];
    let pageToken;
    for (let page = 0; page < 10; page++) {
      const query = new URLSearchParams({ minAccessRole: 'writer', maxResults: '250' });
      if (pageToken) query.set('pageToken', pageToken);
      const data = await this.request('GET', `/users/me/calendarList?${query}`);
      if (!Array.isArray(data?.items)) throw new AppError(502, 'Google returned an invalid calendar list.');
      for (const item of data.items) {
        if (['writer', 'owner'].includes(item.accessRole) && typeof item.id === 'string' && !item.deleted)
          calendars.push({ id: item.id, name: typeof item.summary === 'string' ? item.summary : item.id, timezone: item.timeZone || '' });
      }
      if (!data.nextPageToken) return calendars;
      if (typeof data.nextPageToken !== 'string') throw new AppError(502, 'Google returned an invalid calendar page.');
      pageToken = data.nextPageToken;
    }
    throw new AppError(502, 'Too many calendars to list safely. Use a dedicated booking account.');
  }
  async busy(calendarId, start, end) {
    const data = await this.request('POST', '/freeBusy', { timeMin: start, timeMax: end, items: [{ id: calendarId }] });
    const calendar = data?.calendars?.[calendarId];
    if (!calendar || (calendar.errors && (!Array.isArray(calendar.errors) || calendar.errors.length)) || !Array.isArray(calendar.busy))
      throw new AppError(502, 'Google could not confirm availability for this calendar.');
    return calendar.busy.map(item => {
      const start = Date.parse(item?.start), end = Date.parse(item?.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new AppError(502, 'Google returned an invalid busy period.');
      return { start, end };
    });
  }
  getEvent(calendarId, eventId) {
    return this.request('GET', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, undefined, { allow404: true });
  }
  insertEvent(calendarId, event) {
    return this.request('POST', `/calendars/${encodeURIComponent(calendarId)}/events?sendUpdates=none`, event);
  }
}

export class BookingService {
  constructor({ db, calendar, now = () => Date.now() }) {
    Object.assign(this, { db, calendar, now });
    this.locks = new Set();
    db.exec(`CREATE TABLE IF NOT EXISTS calendar_offers (
      token TEXT PRIMARY KEY, call_id TEXT NOT NULL, agent_id TEXT NOT NULL, config TEXT NOT NULL,
      start INTEGER NOT NULL, end INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS calendar_bookings (
      call_id TEXT PRIMARY KEY, calendar_id TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
      value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS calendar_booking_times ON calendar_bookings(calendar_id,start,end);`);
  }
  getBooking(callId) {
    const row = this.db.prepare('SELECT value FROM calendar_bookings WHERE call_id = ?').get(callId);
    if (!row) return null;
    const record = JSON.parse(row.value);
    return { status: record.status, eventId: record.eventId, start: new Date(record.start).toISOString(), end: new Date(record.end).toISOString(), service: record.service, timezone: record.timezone, needsReview: Boolean(record.needsReview) };
  }
  context({ callId, agentId, profile } = {}) {
    if (typeof callId !== 'string' || !callId || callId.length > 200 || typeof agentId !== 'string' || !agentId || agentId.length > 200)
      throw new AppError(400, 'A verified telephone call is required.');
    if (!profile?.bookingEnabled || !profile.bookingCalendarId || !profile.bookingService) throw new AppError(400, 'Booking is not enabled for this line.');
    const config = digest([...(profile.bookingProvider==='microsoft' ? ['microsoft'] : []),profile.id, profile.bookingCalendarId, profile.bookingService, profile.bookingDuration,
      profile.bookingStart, profile.bookingEnd, profile.bookingWeekdays, profile.bookingLeadHours, profile.bookingHorizonDays, profile.timezone, ...(profile.workflow === 'custom_workflow' && profile.intakeFields?.length ? [profile.intakeFields] : [])]);
    return { callId, agentId, profile, config };
  }
  parts(time, timezone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(time).map(p => [p.type, p.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  }
  allowed(start, end, profile) {
    const now = this.now();
    if (start < now + profile.bookingLeadHours * 3600000 || start > now + profile.bookingHorizonDays * DAY || end - start !== profile.bookingDuration * MINUTE) return false;
    const local = this.parts(start, profile.timezone), finish = this.parts(end, profile.timezone);
    const weekday = String(new Date(`${local.date}T12:00:00Z`).getUTCDay() || 7);
    return profile.bookingWeekdays.split(',').includes(weekday) && local.date === finish.date && local.time >= profile.bookingStart && finish.time <= profile.bookingEnd && local.time < finish.time;
  }
  reservations(calendarId, ignoreCallId = '') {
    const own = this.db.prepare('SELECT start,end FROM calendar_bookings WHERE calendar_id = ? AND call_id != ?').all(calendarId, ignoreCallId);
    const hasApproved = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='approved_job_reservations'").get();
    return hasApproved ? [...own, ...this.db.prepare('SELECT start,end FROM approved_job_reservations WHERE calendar_id = ?').all(calendarId)] : own;
  }
  async availability(context, args = {}) {
    const { callId, agentId, profile, config } = this.context(context);
    if (typeof args.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(args.date) || !Number.isFinite(Date.parse(`${args.date}T00:00:00Z`)) || new Date(`${args.date}T00:00:00Z`).toISOString().slice(0, 10) !== args.date)
      throw new AppError(400, 'Choose a valid date in YYYY-MM-DD format.');
    if (args.afterTime !== undefined && (typeof args.afterTime !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(args.afterTime)))
      throw new AppError(400, 'Choose an earliest local time in HH:mm format.');
    const midnight = Date.parse(`${args.date}T00:00:00Z`);
    if (midnight < this.now() - 2 * DAY || midnight > this.now() + (profile.bookingHorizonDays + 2) * DAY)
      throw new AppError(400, 'That date is outside the booking window.');
    const candidates = [];
    for (let start = midnight - DAY; start < midnight + 2 * DAY; start += 15 * MINUTE) {
      const end = start + profile.bookingDuration * MINUTE;
      if (this.parts(start, profile.timezone).date === args.date && this.allowed(start, end, profile)) candidates.push({ start, end });
    }
    if (!candidates.length) return { slots: [], timezone: profile.timezone, service: profile.bookingService };
    const busy = await this.calendar.busy(profile.bookingCalendarId, new Date(candidates[0].start).toISOString(), new Date(candidates.at(-1).end).toISOString());
    const reserved = this.reservations(profile.bookingCalendarId);
    const available = candidates.filter(slot => (!args.afterTime || this.parts(slot.start, profile.timezone).time >= args.afterTime) && ![...busy, ...reserved].some(item => overlap(slot.start, slot.end, item))).slice(0, 5);
    const expires = this.now() + 15 * MINUTE;
    this.db.prepare('DELETE FROM calendar_offers WHERE expires < ?').run(this.now());
    const slots = available.map(({ start, end }) => {
      const token = randomUUID();
      this.db.prepare('INSERT INTO calendar_offers(token,call_id,agent_id,config,start,end,expires) VALUES(?,?,?,?,?,?,?)').run(token, callId, agentId, config, start, end, expires);
      return { token, start: new Date(start).toISOString(), end: new Date(end).toISOString(), label: new Intl.DateTimeFormat('en-GB', { timeZone: profile.timezone, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(start) };
    });
    return { slots, timezone: profile.timezone, service: profile.bookingService };
  }
  pending(record, message, needsReview = false) {
    // Remember prior confirmation even if a later lookup fails; a missing event must never be recreated.
    record.wasConfirmed = Boolean(record.wasConfirmed || record.status === 'confirmed');
    record.status = 'pending';
    record.needsReview = Boolean(record.needsReview || needsReview);
    this.db.prepare('UPDATE calendar_bookings SET value = ? WHERE call_id = ?').run(JSON.stringify(record), record.callId);
    return { status: 'pending', needsReview: record.needsReview, message };
  }
  confirmed(record, event) {
    if (event?.id !== record.eventId || event.status !== 'confirmed' || Date.parse(event.start?.dateTime) !== record.start || Date.parse(event.end?.dateTime) !== record.end || event.extendedProperties?.private?.switchboardFingerprint !== record.fingerprint) {
      const message = 'The calendar result needs human review. Do not confirm this booking.';
      this.pending(record, message, true);
      throw new AppError(409, message);
    }
    record.status = 'confirmed';
    this.db.prepare('UPDATE calendar_bookings SET value = ? WHERE call_id = ?').run(JSON.stringify(record), record.callId);
    return { status: 'confirmed', eventId: record.eventId, start: new Date(record.start).toISOString(), end: new Date(record.end).toISOString(), timezone: record.timezone, service: record.service, message: `${record.calendarProvider==='microsoft' ? 'Microsoft' : 'Google'} confirmed this appointment. No email or text confirmation has been sent.` };
  }
  async book(context, args = {}) {
    const { callId, agentId, profile, config } = this.context(context);
    const text = (field, max) => {
      if (typeof args[field] !== 'string' || !args[field].trim() || args[field].length > max || /[\u0000-\u001f]/.test(args[field])) throw new AppError(400, `A valid ${field} is required.`);
      return args[field].trim();
    };
    const slotToken = text('slotToken', 100), callerName = text('callerName', 120), callbackNumber = text('callbackNumber', 16), postcode = args.postcode === undefined || args.postcode === '' ? '' : text('postcode', 20);
    const intakeFields = profile.workflow === 'custom_workflow' ? profile.intakeFields || [] : [];
    const submitted = args.intakeAnswers ?? {};
    if (typeof submitted !== 'object' || submitted === null || Array.isArray(submitted) || Object.keys(submitted).some(key => !intakeFields.some(field => field.key === key))) throw new AppError(400, 'Use only this workflow’s requested details.');
    const intakeAnswers = Object.fromEntries(intakeFields.map(field => {
      const value = Object.hasOwn(submitted, field.key) ? submitted[field.key] : '';
      if (typeof value !== 'string' || value.length > 1500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) || (field.required && !value.trim())) throw new AppError(400, `Confirm ${field.label} before booking.`);
      return [field.key, value.trim()];
    }));
    if (!/^\+[1-9]\d{7,14}$/.test(callbackNumber) || args.confirmed !== true) throw new AppError(400, 'Confirm the caller’s agreement and international callback number before booking.');
    const fingerprint = digest([agentId, config, slotToken, callerName, callbackNumber, postcode, ...(intakeFields.length ? [intakeAnswers] : []), ...(context.customer ? [context.customer] : [])]);
    if (this.locks.has(profile.bookingCalendarId)) throw new AppError(409, 'Another booking is being checked. Retry this same request shortly.');
    this.locks.add(profile.bookingCalendarId);
    try {
      const existing = this.db.prepare('SELECT value FROM calendar_bookings WHERE call_id = ?').get(callId);
      let record = existing && JSON.parse(existing.value);
      if (record && record.fingerprint !== fingerprint) throw new AppError(409, 'This call already has a booking attempt. Ask the team to review changes; do not create another appointment.');
      if (record) {
        if (record.needsReview) return this.pending(record, 'The calendar result needs human review. Do not confirm or create another booking.', true);
        let event;
        try { event = await this.calendar.getEvent(record.calendarId, record.eventId); }
        catch { return this.pending(record, 'The existing booking could not be verified. Do not confirm or create another booking. Ask the team to check the calendar.'); }
        if (event) return this.confirmed(record, event);
        if (record.status === 'confirmed' || record.wasConfirmed) return this.pending(record, 'The previous booking is no longer in the calendar. Ask the team to review it; do not recreate it.', true);
      }
      if (!record) {
        const offer = this.db.prepare('SELECT * FROM calendar_offers WHERE token = ?').get(slotToken);
        if (!offer || offer.call_id !== callId || offer.agent_id !== agentId || offer.config !== config || offer.expires < this.now())
          throw new AppError(400, 'This offered slot has expired or belongs to another call. Check availability again.');
        record = { callId, calendarProvider:profile.bookingProvider || 'google', calendarId: profile.bookingCalendarId, eventId: digest(['switchboard-booking', profile.id, callId]), start: offer.start, end: offer.end, fingerprint,
          timezone: profile.timezone, service: profile.bookingService, status: 'pending', callerName, callbackNumber, postcode, intakeAnswers, ...(context.customer ? {customer:context.customer} : {}) };
      }
      if (!this.allowed(record.start, record.end, profile)) throw new AppError(409, 'This slot is no longer within the booking rules. Ask the team to review any pending attempt.');
      const busy = await this.calendar.busy(record.calendarId, new Date(record.start).toISOString(), new Date(record.end).toISOString());
      if ([...busy, ...this.reservations(record.calendarId, callId)].some(item => overlap(record.start, record.end, item)))
        throw new AppError(409, 'That slot is no longer available. Do not confirm it. If a booking was already attempted, ask the team to check it.');
      if (!existing) this.db.prepare('INSERT INTO calendar_bookings(call_id,calendar_id,start,end,value) VALUES(?,?,?,?,?)').run(callId, record.calendarId, record.start, record.end, JSON.stringify(record));
      // shortcut: Google has no atomic free/busy-and-insert; use a dedicated calendar and avoid simultaneous external edits.
      let event;
      try {
        event = await this.calendar.insertEvent(record.calendarId, {
          id: record.eventId, summary: `${record.service} — ${record.callerName}`,
          description: `Booked by Switchboard after caller agreement.\nCaller: ${record.callerName}\nCallback: ${record.callbackNumber}\nPostcode: ${record.postcode || 'Not required'}${record.customer?.kind === 'client' ? `\nCustomer reference: ${record.customer.customerId}` : record.customer ? `\nFictional customer: ${record.customer.customerId}\nSite: ${record.customer.siteId}\nDemo appointment only; no engineer dispatched.` : ''}${intakeFields.map(field => `\n${field.label}: ${record.intakeAnswers?.[field.key] || 'Not supplied'}`).join('')}`,
          start: { dateTime: new Date(record.start).toISOString(), timeZone: record.timezone }, end: { dateTime: new Date(record.end).toISOString(), timeZone: record.timezone },
          transparency: 'opaque', extendedProperties: { private: { switchboardFingerprint: record.fingerprint } },
        });
      } catch {
        return { status: 'pending', message: 'The calendar provider has not confirmed the result. Do not promise a booking. Retry the exact same request to verify it, or ask the team to check the calendar.' };
      }
      return this.confirmed(record, event);
    } finally { this.locks.delete(profile.bookingCalendarId); }
  }
}
