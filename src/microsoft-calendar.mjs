import { AppError } from './validation.mjs';

const origin='https://graph.microsoft.com/v1.0';
const propertyId='String {019fa759-802c-4fc1-973d-9f90d8fbb125} Name SwitchboardBooking';
const rawCalendar=id=>{if(typeof id!=='string' || !id.startsWith('microsoft:') || id.length<11)throw new AppError(400,'Choose a Microsoft calendar.');return id.slice(10);};
const fail=message=>{throw new AppError(502,message);};
const utc=value=>{
  if(!value || typeof value.dateTime!=='string' || !['UTC','Etc/UTC'].includes(value.timeZone))fail('Microsoft returned an unsupported event time zone.');
  const date=value.dateTime.replace(/(\.\d{3})\d+/,'$1');
  const milliseconds=Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(date) ? date : date+'Z');
  if(!Number.isFinite(milliseconds))fail('Microsoft returned an invalid event time.');
  return new Date(milliseconds).toISOString();
};

export class MicrosoftCalendar {
  constructor({db,connection,fetchImpl=fetch}) {
    Object.assign(this,{db,connection,fetch:fetchImpl});this.token=null;this.refreshing=null;
    db.exec('CREATE TABLE IF NOT EXISTS microsoft_booking_attempts (company_id TEXT NOT NULL,calendar_id TEXT NOT NULL,booking_id TEXT NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(company_id,calendar_id,booking_id))');
  }
  get configured(){return this.connection.configured;}
  async accessToken() {
    const refresh=this.connection.refreshToken();
    if(this.token?.refresh===refresh && this.token.expires>Date.now()+60000)return this.token.value;
    if(this.refreshing)return this.refreshing;
    const generation=this.connection.generation;
    this.refreshing=(async()=>{
      let response,data;
      try {
        response=await this.fetch(this.connection.tokenUrl,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:this.connection.clientId,client_secret:this.connection.clientSecret,grant_type:'refresh_token',refresh_token:refresh,scope:'https://graph.microsoft.com/Calendars.ReadWrite offline_access'}),redirect:'error',signal:AbortSignal.timeout(7000)});
        data=await response.json();
      } catch {fail('Microsoft calendar authentication could not be reached.');}
      if(!response.ok || typeof data.access_token!=='string' || !data.access_token || !Number.isFinite(data.expires_in) || data.expires_in<=0)fail('Microsoft calendar authorization failed. Reconnect the account.');
      if(this.connection.generation!==generation || this.connection.refreshToken()!==refresh)throw new AppError(403,'Microsoft calendar access changed. Start again.');
      if(data.refresh_token!==undefined)this.connection.storeRefreshToken(data.refresh_token);
      this.token={value:data.access_token,refresh:this.connection.refreshToken(),expires:Date.now()+Math.min(data.expires_in,3600)*1000};
      return this.token.value;
    })().finally(()=>{this.refreshing=null;});
    return this.refreshing;
  }
  async request(method,path,body) {
    const generation=this.connection.generation,token=await this.accessToken();
    if(!this.connection.connected || this.connection.generation!==generation)throw new AppError(403,'Microsoft calendar access changed.');
    let response;
    try{response=await this.fetch(origin+path,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',Prefer:'outlook.timezone="UTC"'},...(body ? {body:JSON.stringify(body)} : {}),redirect:'error',signal:AbortSignal.timeout(10000)});}
    catch{fail('Microsoft Calendar did not return a reliable result. Check the calendar before retrying.');}
    if(!response.ok){if(response.status===401)this.token=null;fail(`Microsoft Calendar rejected the request (HTTP ${response.status}).`);}
    try{return await response.json();}catch{fail('Microsoft Calendar returned an unreadable response.');}
  }
  async pages(path) {
    const expected=new URL(origin+path),items=[];let next=path;
    for(let page=0;page<20;page++) {
      const data=await this.request('GET',next);
      if(!Array.isArray(data.value))fail('Microsoft returned an invalid calendar list.');
      items.push(...data.value);
      if(!data['@odata.nextLink'])return items;
      const url=new URL(data['@odata.nextLink']);
      if(url.origin!==expected.origin || url.pathname!==expected.pathname || url.username || url.password)fail('Microsoft returned an unsafe paging address.');
      next=url.pathname.replace(/^\/v1\.0/,'')+url.search;
    }
    fail('Too many calendar results. Use a dedicated appointment calendar.');
  }
  async listCalendars() {
    return (await this.pages('/me/calendars?$select=id,name,canEdit')).filter(item=>item.canEdit===true && typeof item.id==='string').map(item=>({id:'microsoft:'+item.id,name:typeof item.name==='string' ? item.name : 'Microsoft calendar',timezone:''}));
  }
  async busy(calendarId,start,end) {
    calendarId=rawCalendar(calendarId);
    const query=new URLSearchParams({startDateTime:start,endDateTime:end,'$select':'id,start,end,showAs,isCancelled','$top':'1000'});
    const events=await this.pages(`/me/calendars/${encodeURIComponent(calendarId)}/calendarView?${query}`);
    return events.filter(event=>event.isCancelled!==true && event.showAs!=='free').map(event=>{
      const start=Date.parse(utc(event.start)),end=Date.parse(utc(event.end));
      if(end<=start)fail('Microsoft returned an invalid busy interval.');
      return {start,end};
    });
  }
  async getEvent(calendarId,bookingId) {
    calendarId=rawCalendar(calendarId);
    const receipt=this.db.prepare('SELECT fingerprint FROM microsoft_booking_attempts WHERE company_id=? AND calendar_id=? AND booking_id=?').get(this.connection.scope,calendarId,bookingId);
    if(!receipt)return null;
    const binding=`${bookingId}:${receipt.fingerprint}`;
    const query=new URLSearchParams({'$filter':`singleValueExtendedProperties/Any(ep: ep/id eq '${propertyId}' and ep/value eq '${binding}')`,'$expand':`singleValueExtendedProperties($filter=id eq '${propertyId}')`,'$top':'2'});
    const events=await this.pages(`/me/calendars/${encodeURIComponent(calendarId)}/events?${query}`);
    if(!events.length)return null;
    if(events.length!==1 || events[0].singleValueExtendedProperties?.find(p=>p.id===propertyId)?.value!==binding)fail('Microsoft booking identity needs human review.');
    const event=events[0];
    if(typeof event.id!=='string' || typeof event.isCancelled!=='boolean')fail('Microsoft returned an incomplete event.');
    return {id:bookingId,providerEventId:event.id,status:event.isCancelled?'cancelled':'confirmed',start:{dateTime:utc(event.start)},end:{dateTime:utc(event.end)},extendedProperties:{private:{switchboardFingerprint:receipt.fingerprint}}};
  }
  async insertEvent(calendarId,event) {
    const publicCalendarId=calendarId;calendarId=rawCalendar(calendarId);
    const fingerprint=event.extendedProperties?.private?.switchboardFingerprint;
    if(!/^[a-zA-Z0-9_-]{1,100}$/.test(event.id) || !/^[a-f0-9]{64}$/.test(fingerprint))throw new AppError(400,'Invalid booking identity.');
    // Persist before dispatch: an uncertain POST must never be repeated even after process restart.
    const claimed=this.db.prepare('INSERT OR IGNORE INTO microsoft_booking_attempts VALUES(?,?,?,?)').run(this.connection.scope,calendarId,event.id,fingerprint);
    if(!claimed.changes) {
      const found=await this.getEvent(publicCalendarId,event.id);
      if(found)return found;
      throw new AppError(409,'A prior Microsoft booking attempt is unresolved. Check the calendar; no second event was sent.');
    }
    await this.request('POST',`/me/calendars/${encodeURIComponent(calendarId)}/events`,{subject:event.summary,body:{contentType:'text',content:event.description},start:{dateTime:new Date(event.start.dateTime).toISOString().replace(/Z$/,''),timeZone:'UTC'},end:{dateTime:new Date(event.end.dateTime).toISOString().replace(/Z$/,''),timeZone:'UTC'},showAs:'busy',isReminderOn:false,transactionId:event.id,singleValueExtendedProperties:[{id:propertyId,value:`${event.id}:${fingerprint}`}]});
    const saved=await this.getEvent(publicCalendarId,event.id);
    if(!saved)fail('Microsoft has not confirmed the event readback.');
    return saved;
  }
}
