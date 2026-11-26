import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AppError } from './validation.mjs';

const MINUTE = 60000, DAY = 86400000;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const overlaps = (start, end, item) => start < item.end && end > item.start;
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const text = (input, field, max, optional = false) => {
  const value = input?.[field];
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw new AppError(400, `A valid ${field} is required.`);
  return value.trim();
};

export class ApprovedJobs {
  constructor({ db, calendar, booking, now = () => Date.now() }) {
    Object.assign(this, { db, calendar, booking, now });
    db.exec(`CREATE TABLE IF NOT EXISTS approved_jobs (
      id TEXT PRIMARY KEY, line_id TEXT NOT NULL, source_call_id TEXT NOT NULL UNIQUE,
      booking_reference TEXT NOT NULL UNIQUE, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approved_job_offers (
      token TEXT PRIMARY KEY, job_id TEXT NOT NULL, call_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      config TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, reserved_until INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS approved_job_bookings (
      job_id TEXT PRIMARY KEY, booking_call_id TEXT NOT NULL, token TEXT NOT NULL UNIQUE, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approved_job_reservations (
      job_id TEXT NOT NULL, calendar_id TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
      PRIMARY KEY(job_id,calendar_id));
      CREATE INDEX IF NOT EXISTS approved_job_booking_call ON approved_job_bookings(booking_call_id);
      CREATE INDEX IF NOT EXISTS approved_job_resource_times ON approved_job_reservations(calendar_id,start,end);`);
  }
  approve(profile, callId, input) {
    if (!profile?.id || typeof callId !== 'string' || !callId || callId.length > 200 || !input || typeof input !== 'object' || Array.isArray(input)) throw new AppError(400, 'A saved line and enquiry are required.');
    if (input.approved !== true) throw new AppError(400, 'Confirm that the job scope, price, duration and resources have been approved.');
    if (this.db.prepare('SELECT id FROM approved_jobs WHERE source_call_id = ?').get(callId)) throw new AppError(409, 'This enquiry already has an approved job. Ask the team to review changes instead of creating another approval.');
    const spec = Object.fromEntries([['title',120],['customerName',120],['callbackNumber',16],['details',4000],['allowedDate',10],['earliestStart',5],['latestFinish',5]].map(([field,max]) => [field,text(input,field,max)]));
    if (!/^\+[1-9]\d{7,14}$/.test(spec.callbackNumber)) throw new AppError(400, 'Use an international callback number.');
    if (!Number.isSafeInteger(input.quotePence) || input.quotePence < 0 || input.quotePence > 1e9 || (input.currency !== undefined && input.currency !== 'GBP')) throw new AppError(400, 'Enter the approved GBP price in whole pence.');
    if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 15 || input.durationMinutes > 600 || input.durationMinutes % 15 || !Number.isInteger(input.bufferMinutes) || input.bufferMinutes < 0 || input.bufferMinutes > 120 || input.bufferMinutes % 15) throw new AppError(400, 'Use a job duration of 15–600 minutes and a buffer of 0–120 minutes, in 15-minute steps.');
    if (!Array.isArray(input.calendarIds) || input.calendarIds.length < 1 || input.calendarIds.length > 4 || input.calendarIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 256 || /[\u0000-\u001f]/.test(id))) throw new AppError(400, 'Select one to four resource calendars.');
    const calendarIds = input.calendarIds.map(id => id.trim());
    if (new Set(calendarIds).size !== calendarIds.length) throw new AppError(400, 'Select distinct resource calendars.');
    if (!validDate(spec.allowedDate) || !timePattern.test(spec.earliestStart) || !timePattern.test(spec.latestFinish) || spec.earliestStart >= spec.latestFinish) throw new AppError(400, 'Use a valid date and a same-day booking window.');
    const minuteOfDay = value => Number(value.slice(0,2)) * 60 + Number(value.slice(3));
    if (minuteOfDay(spec.latestFinish) - minuteOfDay(spec.earliestStart) < input.durationMinutes + input.bufferMinutes) throw new AppError(400, 'The approved window must fit the job and its buffer.');
    if (typeof profile.timezone !== 'string' || !profile.timezone) throw new AppError(400, 'The line needs a valid timezone.');
    try { new Intl.DateTimeFormat('en-GB',{timeZone:profile.timezone}); } catch { throw new AppError(400, 'The line needs a valid timezone.'); }
    if (spec.allowedDate < this.booking.parts(this.now(),profile.timezone).date) throw new AppError(400, 'The approved date cannot be in the past.');
    const order = { ...spec, id:randomUUID(), lineId:profile.id, sourceCallId:callId, bookingReference:randomBytes(8).toString('hex').toUpperCase(), quotePence:input.quotePence, currency:'GBP', durationMinutes:input.durationMinutes, bufferMinutes:input.bufferMinutes, calendarIds, timezone:profile.timezone, createdAt:new Date(this.now()).toISOString() };
    this.db.prepare('INSERT INTO approved_jobs(id,line_id,source_call_id,booking_reference,value) VALUES(?,?,?,?,?)').run(order.id,order.lineId,callId,order.bookingReference,JSON.stringify(order));
    return this.operatorOrder(order);
  }
  bookingRecord(jobId) {
    const row = this.db.prepare('SELECT value FROM approved_job_bookings WHERE job_id = ?').get(jobId);
    return row ? JSON.parse(row.value) : null;
  }
  bookingSummary(record) {
    return record ? { status:record.status, start:new Date(record.start).toISOString(), end:new Date(record.end).toISOString(), reservedUntil:new Date(record.reservedUntil).toISOString(), eventRefs:record.eventRefs, bookingCallId:record.callId, verifiedAt:record.verifiedAt || null, needsReview:Boolean(record.needsReview) } : null;
  }
  operatorOrder(order) {
    const booking = this.bookingSummary(this.bookingRecord(order.id));
    return { ...order, status:booking?.status || 'approved', booking };
  }
  list(lineId) {
    return this.db.prepare('SELECT value FROM approved_jobs WHERE line_id = ? ORDER BY rowid DESC LIMIT 1000').all(lineId).map(row => this.operatorOrder(JSON.parse(row.value)));
  }
  getForCall(callId) {
    return this.db.prepare(`SELECT value FROM approved_jobs WHERE source_call_id = ?
      UNION SELECT approved_jobs.value FROM approved_jobs JOIN approved_job_bookings ON approved_job_bookings.job_id=approved_jobs.id
      WHERE approved_job_bookings.booking_call_id = ?`).all(callId,callId).flatMap(row => {
      const order=JSON.parse(row.value), booking=this.bookingSummary(this.bookingRecord(order.id));
      if (!booking) return [];
      return [{id:order.id,reference:order.bookingReference,bookingReference:order.bookingReference,title:order.title,quotePence:order.quotePence,currency:order.currency,timezone:order.timezone,sourceCallId:order.sourceCallId,status:booking.status,...booking}];
    });
  }
  context({callId,agentId,profile} = {}) {
    if (typeof callId !== 'string' || !callId || callId.length > 200 || typeof agentId !== 'string' || !agentId || agentId.length > 200 || !profile?.id) throw new AppError(400, 'A verified telephone call is required.');
    if (profile.approvedBookingEnabled !== true) throw new AppError(403, 'Approved-job booking is not enabled for this line.');
    return {callId,agentId,profile,config:digest([profile.id,profile.timezone,profile.bookingLeadHours ?? 24,profile.bookingHorizonDays ?? 30])};
  }
  findOrder(profile,args) {
    const reference = typeof args?.bookingReference === 'string' ? args.bookingReference.replace(/[ -]/g,'').toUpperCase() : '';
    const phone = typeof args?.callbackNumber === 'string' ? args.callbackNumber.trim() : '';
    const row = /^[0-9A-F]{16}$/.test(reference) && this.db.prepare('SELECT value FROM approved_jobs WHERE booking_reference = ? AND line_id = ?').get(reference,profile.id);
    const order = row ? JSON.parse(row.value) : null;
    if (!order || order.callbackNumber !== phone) throw new AppError(400, 'The booking reference and callback number could not be verified. Ask the team for help.');
    return order;
  }
  jobSummary(order) {
    return {reference:order.bookingReference,title:order.title,customerName:order.customerName,details:order.details,quotePence:order.quotePence,currency:order.currency,durationMinutes:order.durationMinutes,bufferMinutes:order.bufferMinutes,allowedDate:order.allowedDate,timezone:order.timezone};
  }
  allowed(start,end,reservedUntil,order,profile) {
    const now=this.now();
    if (start < now + (profile.bookingLeadHours ?? 24)*3600000 || start > now+(profile.bookingHorizonDays ?? 30)*DAY || end-start!==order.durationMinutes*MINUTE || reservedUntil-end!==order.bufferMinutes*MINUTE) return false;
    const local=this.booking.parts(start,order.timezone), finish=this.booking.parts(reservedUntil,order.timezone);
    return local.date===order.allowedDate && finish.date===order.allowedDate && local.time>=order.earliestStart && finish.time<=order.latestFinish && local.time<finish.time;
  }
  reservations(calendarId,ignoreJobId='') {
    const moves=this.db.prepare('SELECT start,end FROM approved_job_reservations WHERE calendar_id = ? AND job_id != ?').all(calendarId,ignoreJobId);
    const surveys=this.db.prepare('SELECT start,end FROM calendar_bookings WHERE calendar_id = ?').all(calendarId);
    return [...moves,...surveys];
  }
  async availability(context,args={}) {
    const {callId,agentId,profile,config}=this.context(context), order=this.findOrder(profile,args);
    if (args.date!==order.allowedDate) throw new AppError(400, 'This approval is for a different date. A changed date needs the team to review the job.');
    if (args.afterTime!==undefined && (typeof args.afterTime!=='string' || !timePattern.test(args.afterTime))) throw new AppError(400, 'Use HH:mm for the earliest local start time.');
    const existing=this.bookingRecord(order.id);
    if (existing) return {status:existing.status==='confirmed'?'already_booked':'pending',slots:[],job:this.jobSummary(order),booking:{...this.bookingSummary(existing),eventRefs:undefined},message:'This approved job already has a booking attempt. Do not create another. The team must review any changes; stored confirmation is not a live calendar sync.'};
    const midnight=Date.parse(`${order.allowedDate}T00:00:00Z`),candidates=[];
    for(let start=midnight-DAY;start<midnight+2*DAY;start+=15*MINUTE) {
      const end=start+order.durationMinutes*MINUTE,reservedUntil=end+order.bufferMinutes*MINUTE;
      if(this.allowed(start,end,reservedUntil,order,profile)) candidates.push({start,end,reservedUntil});
    }
    if(!candidates.length) return {slots:[],job:this.jobSummary(order),timezone:order.timezone};
    const busy=await Promise.all(order.calendarIds.map(id=>this.calendar.busy(id,new Date(candidates[0].start).toISOString(),new Date(candidates.at(-1).reservedUntil).toISOString())));
    const blocked=[...busy.flat(),...order.calendarIds.flatMap(id=>this.reservations(id))];
    const available=candidates.filter(slot=>(!args.afterTime || this.booking.parts(slot.start,order.timezone).time>=args.afterTime) && !blocked.some(item=>overlaps(slot.start,slot.reservedUntil,item))).slice(0,5);
    this.db.prepare('DELETE FROM approved_job_offers WHERE expires < ?').run(this.now());
    const slots=available.map(slot=>{
      const token=randomUUID();
      this.db.prepare('INSERT INTO approved_job_offers(token,job_id,call_id,agent_id,config,start,end,reserved_until,expires) VALUES(?,?,?,?,?,?,?,?,?)').run(token,order.id,callId,agentId,config,slot.start,slot.end,slot.reservedUntil,this.now()+15*MINUTE);
      return {token,start:new Date(slot.start).toISOString(),end:new Date(slot.end).toISOString(),label:new Intl.DateTimeFormat('en-GB',{timeZone:order.timezone,weekday:'long',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit',timeZoneName:'short'}).format(slot.start)};
    });
    return {slots,job:this.jobSummary(order),timezone:order.timezone};
  }
  writeRecord(record) {
    this.db.prepare('UPDATE approved_job_bookings SET value = ? WHERE job_id = ?').run(JSON.stringify(record),record.jobId);
  }
  pending(record,message,needsReview=false) {
    record.status='pending'; record.needsReview=Boolean(record.needsReview || needsReview); this.writeRecord(record);
    return {status:'pending',bookingReference:record.bookingReference,needsReview:record.needsReview,message};
  }
  verified(record,event,ref) {
    return event?.id===ref.eventId && event.status==='confirmed' && Date.parse(event.start?.dateTime)===record.start && Date.parse(event.end?.dateTime)===record.reservedUntil && event.extendedProperties?.private?.switchboardFingerprint===record.fingerprint;
  }
  confirmed(record,order) {
    record.status='confirmed';record.verifiedAt=new Date(this.now()).toISOString();this.writeRecord(record);
    return {status:'confirmed',bookingReference:order.bookingReference,title:order.title,start:new Date(record.start).toISOString(),end:new Date(record.end).toISOString(),timezone:order.timezone,quotePence:order.quotePence,currency:order.currency,message:'The calendar confirmed all required resource calendars. No payment was collected and no email or text was sent.'};
  }
  async book(context,args={}) {
    const {callId,agentId,profile,config}=this.context(context);
    const token=text(args,'slotToken',100);
    if(args.confirmed!==true) throw new AppError(400,'Read back the approved scope, price and appointment and obtain caller agreement before booking.');
    const prior=this.db.prepare('SELECT value FROM approved_job_bookings WHERE token = ?').get(token);
    let record=prior ? JSON.parse(prior.value) : null;
    const offer=record ? null : this.db.prepare('SELECT * FROM approved_job_offers WHERE token = ?').get(token);
    if(record ? record.callId!==callId || record.agentId!==agentId || record.config!==config : !offer || offer.call_id!==callId || offer.agent_id!==agentId || offer.config!==config || offer.expires<this.now()) throw new AppError(400,'This offered slot expired or belongs to another call. Check availability again.');
    const row=this.db.prepare('SELECT value FROM approved_jobs WHERE id = ? AND line_id = ?').get(record?.jobId || offer.job_id,profile.id);
    if(!row) throw new AppError(400,'The approved job could not be verified.');
    const order=JSON.parse(row.value),resources=[...order.calendarIds].sort();
    if(resources.some(id=>this.booking.locks.has(id))) throw new AppError(409,'Another booking is using a required resource. Retry this same request shortly.');
    resources.forEach(id=>this.booking.locks.add(id));
    try {
      const current=this.bookingRecord(order.id);
      if(current && current.token!==token) throw new AppError(409,'This approved job already has a booking attempt. Do not create another; ask the team to review it.');
      if(current) record=current;
      if(record?.needsReview) return this.pending(record,'The calendar result needs human review. Do not confirm or create another booking.',true);
      const refs=record?.eventRefs || resources.map(calendarId=>({calendarId,eventId:digest(['switchboard-approved-job',order.id,calendarId])}));
      let missing=refs;
      if(record) {
        let events;
        try {events=await Promise.all(refs.map(ref=>this.calendar.getEvent(ref.calendarId,ref.eventId)));}
        catch {return this.pending(record,'The existing result could not be verified. Do not confirm. Retry this same request or ask the team to check the calendars.');}
        if(events.some((event,index)=>event && !this.verified(record,event,refs[index]))) return this.pending(record,'A resource event was changed or cancelled. The team must review this job; do not recreate or confirm it.',true);
        missing=refs.filter((_,index)=>!events[index]);
        if(!missing.length) return this.confirmed(record,order);
        if(record.verifiedAt) return this.pending(record,'A previously confirmed resource event is missing. Ask the team to review it; do not recreate it.',true);
      }
      const start=record?.start ?? offer.start,end=record?.end ?? offer.end,reservedUntil=record?.reservedUntil ?? offer.reserved_until;
      if(!this.allowed(start,end,reservedUntil,order,profile)) throw new AppError(409,'The slot is no longer inside the approved booking rules. Ask the team to check any pending result.');
      const busy=await Promise.all(missing.map(ref=>this.calendar.busy(ref.calendarId,new Date(start).toISOString(),new Date(reservedUntil).toISOString())));
      if(busy.flat().some(item=>overlaps(start,reservedUntil,item)) || resources.some(id=>this.reservations(id,order.id).some(item=>overlaps(start,reservedUntil,item)))) throw new AppError(409,'A required resource is no longer available. Do not confirm the job; the team must review any pending result.');
      if(!record) {
        record={jobId:order.id,bookingReference:order.bookingReference,callId,agentId,config,token,start,end,reservedUntil,eventRefs:refs,status:'pending',verifiedAt:null,needsReview:false,fingerprint:digest([order.id,order.createdAt,token,start,end,reservedUntil])};
        this.db.exec('BEGIN IMMEDIATE');
        try {
          if(resources.some(id=>this.reservations(id,order.id).some(item=>overlaps(start,reservedUntil,item)))) throw new AppError(409,'A required resource was just reserved. Check availability again.');
          this.db.prepare('INSERT INTO approved_job_bookings(job_id,booking_call_id,token,value) VALUES(?,?,?,?)').run(order.id,callId,token,JSON.stringify(record));
          for(const id of resources) this.db.prepare('INSERT INTO approved_job_reservations(job_id,calendar_id,start,end) VALUES(?,?,?,?)').run(order.id,id,start,reservedUntil);
          this.db.exec('COMMIT');
        } catch(error) {this.db.exec('ROLLBACK');throw error;}
      }
      // shortcut: Google has no multi-calendar transaction; retain all reservations and recover partial writes before confirming.
      const results=await Promise.allSettled(missing.map(ref=>this.calendar.insertEvent(ref.calendarId,{
        id:ref.eventId,summary:`${order.title} — ${order.customerName}`,
        description:`Approved job ${order.bookingReference}. Caller agreed to this scope and GBP ${(order.quotePence/100).toFixed(2)}; payment not collected.\nCustomer: ${order.customerName}\nCallback: ${order.callbackNumber}\n${order.details}\nJob duration: ${order.durationMinutes} minutes; resource buffer after job: ${order.bufferMinutes} minutes.`,
        start:{dateTime:new Date(start).toISOString(),timeZone:order.timezone},end:{dateTime:new Date(reservedUntil).toISOString(),timeZone:order.timezone},transparency:'opaque',extendedProperties:{private:{switchboardFingerprint:record.fingerprint}},
      })));
      if(results.some((result,index)=>result.status==='fulfilled' && !this.verified(record,result.value,missing[index]))) return this.pending(record,'A resource confirmation did not match the approved job. Ask the team to check all calendars.',true);
      if(results.some(result=>result.status==='rejected')) return this.pending(record,'Not all resources are confirmed. Do not promise a booking. Retry the exact same request to verify it, or ask the team to check all resource calendars.');
      return this.confirmed(record,order);
    } finally {resources.forEach(id=>this.booking.locks.delete(id));}
  }
}
