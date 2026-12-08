import {AppError} from './validation.mjs';
import {summaryText} from './sms.mjs';

export const validEmail = value => typeof value==='string' && value.length<=254 && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,188}[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(value) && !value.includes('..');
const fail=(status,message)=>{throw new AppError(status,message);};
// Allows the ten-minute maximum call plus analysis time, but never waits indefinitely.
const requestLifetimeMs=30*60000;

export class MailSender {
  constructor(connection,{fetchImpl=fetch}={}) {this.connection=connection;this.fetch=fetchImpl;}
  get configured(){return this.connection.connected;}
  get bindingId(){return this.connection.bindingId;}
  async send({to,subject,body}) {
    if(!validEmail(to) || typeof subject!=='string' || /[\r\n]/.test(subject) || subject.length>200 || typeof body!=='string' || body.length>12000)throw Object.assign(new Error('Invalid email.'),{definite:true});
    const c=this.connection,generation=c.generation;
    let token;
    try {
      const response=await this.fetch(c.tokenUrl,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:c.clientId,client_secret:c.clientSecret,refresh_token:c.refreshToken(),grant_type:'refresh_token',...(c.provider==='microsoft'?{scope:[...c.scopes,'offline_access'].join(' ')}:{})})});
      const data=await response.json();
      if(!response.ok || typeof data.access_token!=='string' || !data.access_token)throw Error('Token unavailable');
      if(!c.connected || c.generation!==generation)throw Error('Mailbox disconnected');
      if(c.provider==='microsoft' && data.refresh_token)c.storeRefreshToken(data.refresh_token);
      token=data.access_token;
    }catch{throw Object.assign(new Error('Reconnect the sending mailbox.'),{definite:true});}
    const google=c.provider==='google';
    const mime=`To: ${to}\r\nSubject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(body).toString('base64').match(/.{1,76}/g)?.join('\r\n') || ''}`;
    const payload=google?{raw:Buffer.from(mime).toString('base64url')}:{message:{subject,body:{contentType:'Text',content:body},toRecipients:[{emailAddress:{address:to}}]},saveToSentItems:true};
    const r=await this.fetch(google?'https://gmail.googleapis.com/gmail/v1/users/me/messages/send':'https://graph.microsoft.com/v1.0/me/sendMail',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(payload)});
    if(!r.ok)throw Object.assign(new Error('The mailbox provider rejected this email.'),{definite:r.status>=400 && r.status<500});
    const receipt=google?await r.json():{};
    if(google && typeof receipt.id!=='string')throw Error('Uncertain email receipt.');
    return {status:'accepted',providerId:receipt.id || null};
  }
}

export class EmailService {
  constructor({store,mailboxFor,calendarFor,now=Date.now}) {
    Object.assign(this,{store,db:store.db,mailboxFor,calendarFor,now});
    this.db.exec('CREATE TABLE IF NOT EXISTS email_outbox (call_id TEXT PRIMARY KEY,line_id TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,value TEXT NOT NULL)');
    for(const row of this.db.prepare("SELECT * FROM email_outbox WHERE status='sending'").all())this.write({...JSON.parse(row.value),status:'unknown',reason:'Sending was interrupted. Check the mailbox before any manual follow-up; no automatic retry.'});
  }
  get(callId){const row=this.db.prepare('SELECT value FROM email_outbox WHERE call_id=?').get(callId);return row?JSON.parse(row.value):null;}
  write(item){item={...item,updatedAt:new Date(this.now()).toISOString()};this.db.prepare('UPDATE email_outbox SET status=?,value=? WHERE call_id=?').run(item.status,JSON.stringify(item),item.callId);return item;}
  list(lineId){this.store.line(lineId);return this.db.prepare('SELECT value FROM email_outbox WHERE line_id=? ORDER BY created DESC LIMIT 50').all(lineId).map(row=>JSON.parse(row.value));}
  request(call,args) {
    if(!call || call.call_type!=='phone_call' || call.direction!=='inbound' || call.call_status!=='ongoing' || typeof call.call_id!=='string' || !call.call_id || call.call_id.length>200)fail(403,'Email requests require an ongoing incoming telephone call.');
    const p=this.store.profileSnapshot(call.agent_id),current=p && this.store.line(p.id);
    if(!p || !['simulated','live'].includes(p.emailMode) || current.emailMode!==p.emailMode || current.emailProvider!==p.emailProvider)fail(403,'Email is not enabled for this agent.');
    if((this.db.prepare('SELECT rank FROM calls WHERE id=?').get(call.call_id)?.rank || 0)>=2)fail(403,'This call has ended.');
    const previous=this.get(call.call_id);
    if(previous && (previous.lineId!==p.id || previous.agentId!==call.agent_id))fail(403,'Email request belongs to another call or company.');
    if(args?.cancel===true){if(previous && previous.status==='requested')this.write({...previous,status:'cancelled',to:'',reason:'Caller withdrew email permission.'});return {status:'cancelled',message:'No email will be sent for this request.'};}
    if(args?.confirmed!==true || !validEmail(args.email) || !['summary','appointment','information'].includes(args.kind))fail(400,'Ask for the email, read it back, and get explicit permission for this message type.');
    if(p.emailMode==='live' && !this.mailboxFor(p.companyId,p.emailProvider).sender.configured)fail(503,'The company sending mailbox is not connected. Do not promise an email.');
    if(args.kind==='information' && !p.emailInformation?.trim())fail(400,'No approved information email is configured. Offer a team follow-up instead.');
    if(previous){if(previous.status==='requested' && previous.to===args.email && previous.kind===args.kind)return this.receipt(previous);fail(409,'An email request already exists for this call. Cancel it if the caller no longer wants it; do not send a duplicate.');}
    if(this.db.prepare('SELECT count(*) AS n FROM email_outbox WHERE line_id=? AND created>?').get(p.id,this.now()-3600000).n>=30 || this.db.prepare("SELECT count(*) AS n FROM email_outbox WHERE lower(json_extract(value,'$.to'))=lower(?) AND created>?").get(args.email,this.now()-3600000).n>=3)fail(429,'Email requests are temporarily limited. Offer team help.');
    const item={callId:call.call_id,lineId:p.id,agentId:call.agent_id,companyId:p.companyId || null,provider:p.emailProvider,mode:p.emailMode,mailboxId:p.emailMode==='live'?this.mailboxFor(p.companyId,p.emailProvider).sender.bindingId:null,to:args.email,kind:args.kind,status:'requested',reason:'Waiting for the call to finish; nothing sent yet.',createdAt:new Date(this.now()).toISOString()};
    this.db.prepare('INSERT INTO email_outbox VALUES(?,?,?,?,?)').run(item.callId,item.lineId,item.status,this.now(),JSON.stringify(item));
    return this.receipt(item);
  }
  receipt(item){return {status:item.mode==='simulated'?'simulated_request':'requested',message:item.mode==='simulated'?'Demo only: an email preview will be saved after the call. No email will be sent.':'Email request recorded. Sending will be attempted after the call. Do not say it was sent or delivered.'};}
  enqueue(call,profile) {
    const item=this.get(call.id);if(!item || item.status!=='requested' || call.status!=='analysed')return;
    if(call.agentId!==item.agentId || call.lineId!==item.lineId)return;
    if(this.now()-Date.parse(item.createdAt)>=requestLifetimeMs)return this.write({...item,status:'failed',reason:'Call analysis did not arrive before the request expired. No email sent; follow up manually.'});
    const ended=Date.parse(call.endedAt),current=this.store.line(item.lineId);
    if(!Number.isFinite(ended) || ended>this.now()+60000 || this.now()-ended>900000 || current.emailMode!==item.mode || current.emailProvider!==item.provider)return this.write({...item,status:'skipped',reason:'The request expired or email settings changed.'});
    const runtime=this.calendarFor(profile.companyId,profile.bookingProvider),booking=runtime.booking.getBooking(call.id);
    let body,subject;
    if(item.kind==='information'){subject=`${profile.businessName}: requested information`;body=profile.emailInformation;}
    else if(item.kind==='appointment'){
      if(booking?.status!=='confirmed' || booking.needsReview)return this.write({...item,status:'skipped',reason:'No confirmed appointment exists for this call. No confirmation email sent.'});
      subject=`${profile.businessName}: appointment confirmation`;
      body=`Your ${booking.service || profile.bookingService} appointment is confirmed for ${new Date(booking.start).toLocaleString('en-GB',{timeZone:profile.timezone})} (${profile.timezone}).\nReference: ${booking.eventId}\nPlease contact the business if you need to make changes.`;
    }else{
      subject=`${profile.businessName}: your call summary`;
      body=summaryText({...call,analysis:{...call.analysis,custom_analysis_data:{...call.analysis?.custom_analysis_data,sms_topic:call.analysis?.custom_analysis_data?.email_topic}}},profile,booking,runtime.approvedJobs.getForCall(call.id));
    }
    return this.write({...item,status:'pending',body,subject,expiresAt:ended+900000,reason:'Waiting to send the requested email.'});
  }
  async process(){
    // Uses persisted creation time, including requests made before this worker was deployed.
    for(const row of this.db.prepare("SELECT value FROM email_outbox WHERE status='requested' AND created<=? ORDER BY created LIMIT 100").all(this.now()-requestLifetimeMs))
      this.write({...JSON.parse(row.value),status:'failed',reason:'Call analysis did not arrive before the request expired. No email sent; follow up manually.'});
    for(const row of this.db.prepare("SELECT value FROM email_outbox WHERE status='pending' ORDER BY created LIMIT 10").all()){
      if(this.stopped)break;let item=JSON.parse(row.value);const p=this.store.line(item.lineId);
      if(this.now()>=item.expiresAt || p.emailMode!==item.mode || p.emailProvider!==item.provider){this.write({...item,status:'skipped',reason:'Expired or settings changed before sending.'});continue;}
      if(item.mode==='live' && (!item.mailboxId || item.mailboxId!==this.mailboxFor(item.companyId,item.provider).sender.bindingId)){this.write({...item,status:'skipped',reason:'The sending mailbox changed or disconnected. No email sent.'});continue;}
      if(!this.db.prepare("UPDATE email_outbox SET status='sending' WHERE call_id=? AND status='pending'").run(item.callId).changes)continue;
      item=this.write({...item,status:'sending'});
      if(item.mode==='simulated'){this.write({...item,status:'simulated',reason:'Demo preview only. No email sent.'});continue;}
      try{const receipt=await this.mailboxFor(item.companyId,item.provider).sender.send(item);this.write({...item,...receipt,reason:'Accepted by the mailbox provider; inbox delivery is not confirmed.'});}
      catch(error){this.write({...item,status:error.definite?'failed':'unknown',reason:error.definite?'Mailbox rejected the email. Review the connection.':'Sending result uncertain. Check the mailbox; no automatic resend.'});}
    }
  }
  run(){if(this.running)return this.running;this.running=this.process().finally(()=>{this.running=null;});return this.running;}
  start(){if(this.timer)return;this.stopped=false;this.timer=setInterval(()=>this.run().catch(()=>{}),5000);this.timer.unref();}
  async stop(){this.stopped=true;clearInterval(this.timer);this.timer=null;await this.running;}
}
