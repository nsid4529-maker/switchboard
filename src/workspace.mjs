import { randomUUID } from 'node:crypto';
import { AppError } from './validation.mjs';
import { supportedNumber } from './sms.mjs';

const fail=(status,message)=>{throw new AppError(status,message);};
const text=(value,max)=>typeof value==='string' && value.length<=max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const object=value=>value && typeof value==='object' && !Array.isArray(value);

export class SmallBusinessWorkspace {
  constructor({store,customers,connections}) {
    Object.assign(this,{store,db:store.db,customers,connections});
    this.db.exec(`CREATE TABLE IF NOT EXISTS workspace_requests (id TEXT PRIMARY KEY,line_id TEXT NOT NULL REFERENCES lines(id),customer_reference TEXT,call_id TEXT UNIQUE,version INTEGER NOT NULL,value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS workspace_requests_customer ON workspace_requests(line_id,customer_reference);`);
  }
  local(lineId) {
    const line=this.store.line(lineId);
    if(this.connections.row(lineId) || line.demoDataset) fail(409,'This line uses an external or specialist data system. Manage it in Connections; local workspace changes are disabled.');
    return line;
  }
  list(lineId,{query='',offset=0}={}) {
    const line=this.local(lineId);
    if(!text(query,100) || !Number.isInteger(offset) || offset<0 || offset>2000)fail(400,'Enter a short search and a valid page.');
    const rows=this.db.prepare("SELECT reference,phone,version,value,customer_key FROM customer_records WHERE line_id=? AND (instr(lower(reference),lower(?))>0 OR instr(lower(value),lower(?))>0 OR instr(phone,?)>0) ORDER BY reference LIMIT 51 OFFSET ?").all(lineId,query,query,query,offset);
    return {mode:'switchboard',total:this.customers.count(lineId),hasMore:rows.length>50,fields:line.customerFields,customers:rows.slice(0,50).map(row=>({reference:row.reference,customerKey:row.customer_key,phone:row.phone,version:row.version,fields:JSON.parse(row.value).fields}))};
  }
  saveCustomer(lineId,reference,input,actor) {
    const line=this.local(lineId),current=reference ? this.customers.record(lineId,reference) : null;
    if(reference && !current)fail(404,'Customer not found.');
    if(!line.customerFields.length)fail(400,'Set up customer columns first.');
    if(!object(input) || !object(input.fields) || !Number.isInteger(input.version) || input.version!==(current?.version || 0))fail(409,'The customer changed. Reload before saving.');
    const allowed=new Set(line.customerFields.map(field=>field.key));
    if(!Object.keys(input.fields).length || Object.entries(input.fields).some(([key,value])=>!allowed.has(key) || !text(value,1000)))fail(400,'Use only configured customer fields, up to 1,000 characters each.');
    if(current && input.phone!==undefined && input.phone!==current.phone)fail(400,'The verification mobile cannot be changed here. Contact the operator for a reviewed identity change.');
    if(!current && (!supportedNumber(input.phone) || this.customers.count(lineId)>=2000))fail(400,'Use a supported UK/US mobile number; this prototype allows 2,000 customers per line.');
    if(!current && this.db.prepare('SELECT 1 FROM customer_records WHERE line_id=? AND phone=?').get(lineId,input.phone))fail(409,'This mobile already belongs to a customer on this line.');
    const ref=reference || `C-${randomUUID()}`,key=current?.customer_key || randomUUID(),version=input.version+1;
    const value={...(current?.value || {source:'Switchboard workspace'}),fields:{...Object.fromEntries(line.customerFields.map(field=>[field.key,''])),...current?.value.fields,...input.fields},updatedAt:new Date().toISOString()};
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if(current)this.db.prepare('UPDATE customer_records SET version=?,value=? WHERE line_id=? AND reference=?').run(version,JSON.stringify(value),lineId,ref);
      else this.db.prepare('INSERT INTO customer_records(line_id,reference,phone,version,value,customer_key) VALUES(?,?,?,?,?,?)').run(lineId,ref,input.phone,version,JSON.stringify(value),key);
      this.customers.audit(lineId,ref,null,{kind:current?'workspace_update':'workspace_create',actor,version,fields:Object.keys(input.fields)});
      this.db.exec('COMMIT');
    } catch(error){this.db.exec('ROLLBACK');throw error;}
    return this.customers.overview(lineId,ref).customer;
  }
  customer(lineId,reference) {
    this.local(lineId);
    const row=this.customers.record(lineId,reference);
    if(!row)fail(404,'Customer not found.');
    const result=this.customers.overview(lineId,reference);
    return {...result,customer:{...result.customer,phone:row.phone}};
  }
  export(lineId) {
    const line=this.local(lineId),headers=[line.customerReferenceColumn || 'Reference',line.customerPhoneColumn || 'Mobile',...line.customerFields.map(field=>field.source)];
    const cell=value=>`"${String(value ?? '').replace(/^[=+@\-\t\r]/,"'$&").replaceAll('"','""')}"`;
    const rows=this.db.prepare('SELECT reference,phone,value FROM customer_records WHERE line_id=? ORDER BY reference').all(lineId);
    return [headers,...rows.map(row=>[row.reference,row.phone,...line.customerFields.map(field=>JSON.parse(row.value).fields[field.key] || '')])].map(row=>row.map(cell).join(',')).join('\r\n');
  }
  request(lineId,id) {
    this.local(lineId);const row=this.db.prepare('SELECT * FROM workspace_requests WHERE id=? AND line_id=?').get(id,lineId);
    if(!row)fail(404,'Request not found.');
    const value=JSON.parse(row.value),booking=this.db.prepare('SELECT value FROM calendar_bookings WHERE call_id=?').get(value.bookingKey || row.call_id || `request:${id}`);
    return {id,lineId,customerReference:row.customer_reference,callId:row.call_id,version:row.version,...value,booking:booking ? JSON.parse(booking.value) : null};
  }
  requests(lineId,reference='') {
    this.local(lineId);
    return this.db.prepare('SELECT id FROM workspace_requests WHERE line_id=? AND (?=\'\' OR customer_reference=?) ORDER BY rowid DESC LIMIT 100').all(lineId,reference,reference).map(row=>this.request(lineId,row.id));
  }
  saveRequest(lineId,id,input,actor) {
    this.local(lineId);const old=id ? this.request(lineId,id) : null;
    if(!object(input) || input.version!==(old?.version || 0))fail(409,'The request changed. Reload before saving.');
    if(!text(input.title,160) || !input.title.trim() || !text(input.notes,4000) || !['open','in_progress','done'].includes(input.status))fail(400,'Enter a title, notes and a valid work status.');
    const reference=old?.customerReference || input.customerReference;
    if(reference && !this.customers.record(lineId,reference))fail(400,'Choose a customer from this workspace.');
    if(!old && !reference)fail(400,'Choose a customer from this workspace.');
    const value={title:input.title.trim(),notes:input.notes,status:input.status,createdAt:old?.createdAt || new Date().toISOString(),updatedAt:new Date().toISOString(),actor,...(old?.bookingKey ? {bookingKey:old.bookingKey} : {})};
    if(old)this.db.prepare('UPDATE workspace_requests SET version=version+1,customer_reference=?,value=? WHERE id=?').run(reference || null,JSON.stringify(value),id);
    else {id=randomUUID();this.db.prepare('INSERT INTO workspace_requests VALUES(?,?,?,NULL,1,?)').run(id,lineId,reference,JSON.stringify(value));}
    return this.request(lineId,id);
  }
  observe(call) {
    if(!call || call.callType!=='phone_call' || call.direction!=='inbound' || this.connections.row(call.lineId) || this.store.line(call.lineId).demoDataset)return;
    const access=this.db.prepare('SELECT * FROM customer_access WHERE call_id=?').get(call.id);
    // A caller-supplied reference is not an identity binding. Only a proven call gets a customer link.
    const verified=access?.agent_id===call.agentId && access.line_id===call.lineId && ['verified','verified_ended'].includes(access.status);
    const reference=verified && this.customers.record(call.lineId,access.reference) ? access.reference : null;
    const fields=call.analysis?.custom_analysis_data || {};
    const value={title:text(fields.request,160)&&fields.request.trim() ? fields.request.trim() : 'Telephone enquiry',notes:typeof call.summary==='string' ? call.summary.slice(0,4000) : '',status:'open',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),actor:'telephone',bookingKey:call.id};
    this.db.prepare('INSERT OR IGNORE INTO workspace_requests VALUES(?,?,?,?,1,?)').run(randomUUID(),call.lineId,reference,call.id,JSON.stringify(value));
  }
  bookingContext(lineId,id) {
    const profile=this.local(lineId),request=this.request(lineId,id);
    if(request.status==='done')fail(409,'Reopen this request before booking.');
    const customer=this.customers.record(lineId,request.customerReference);
    if(!customer)fail(400,'Link a verified customer before booking from this request.');
    if(request.booking && ((request.booking.calendarProvider || 'google')!==(profile.bookingProvider || 'google') || request.booking.calendarId!==profile.bookingCalendarId))fail(409,'This request already has a booking on its original calendar. Review that booking before changing providers.');
    return {callId:request.bookingKey || request.callId || `request:${id}`,agentId:request.callId ? this.db.prepare('SELECT value FROM calls WHERE id=?').get(request.callId) && JSON.parse(this.db.prepare('SELECT value FROM calls WHERE id=?').get(request.callId).value).agentId : `workspace:${lineId}`,profile,customer:{kind:'client',lineId,customerId:request.customerReference}};
  }
}
