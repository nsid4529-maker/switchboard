import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { GoogleConnection } from '../src/google-auth.mjs';
import { MicrosoftCalendar } from '../src/microsoft-calendar.mjs';
import { BookingService } from '../src/calendar.mjs';

function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const requests=[],events=[];let uncertain=false;
  const fetchImpl=async(url,init)=>{
    requests.push({url,init});
    if(url.includes('/token'))return Response.json({access_token:'access-private',refresh_token:'rotated-private',expires_in:3600,scope:'Calendars.ReadWrite'});
    if(url.includes('/calendarView'))return Response.json({value:events.map(e=>({...e,showAs:'busy'}))});
    if(url.includes('/me/calendars?'))return Response.json({value:[{id:'demo',name:'Outlook demo',canEdit:true},{id:'readonly',canEdit:false}]});
    if(init.method==='POST'){
      const body=JSON.parse(init.body);events.push({...body,id:'graph-'+events.length,isCancelled:false});
      if(uncertain)throw Error('Connection lost after creation');return Response.json(events.at(-1));
    }
    const filter=new URL(url).searchParams.get('$filter');
    return Response.json({value:events.filter(e=>filter?.includes(e.singleValueExtendedProperties[0].value))});
  };
  const connection=new GoogleConnection({db,provider:'microsoft',scope:'company-a',clientId:'client',clientSecret:'server-secret',redirectUri:'https://switchboard.example/api/calendar/oauth/microsoft/callback',fetchImpl});
  const api=new MicrosoftCalendar({db,connection,fetchImpl});
  const connect=async()=>{const flow=connection.begin('session');await connection.finish({state:flow.state,cookie:flow.state,code:'test-code',sessionValid:s=>s==='session'});return flow;};
  return {db,requests,events,connection,api,connect,setUncertain:()=>{uncertain=true;}};
}

test('Microsoft OAuth binds state, uses PKCE, encrypts tenant tokens and rotates refresh tokens',async t=>{
  const f=fixture(t),flow=f.connection.begin('session');
  assert.match(flow.url,/login.microsoftonline.com/);assert.match(flow.url,/code_challenge_method=S256/);assert.match(flow.url,/offline_access/);
  await assert.rejects(f.connection.finish({state:flow.state,cookie:'a'.repeat(64),code:'code',sessionValid:()=>true}),e=>e.status===403);
  await f.connect();assert.equal(f.connection.refreshToken(),'rotated-private');
  const saved=f.db.prepare('SELECT value FROM microsoft_company_connections').get().value;assert.ok(!saved.includes('rotated-private'));
  assert.equal((await f.api.listCalendars()).length,1);
  assert.equal(f.requests.filter(r=>r.url.includes('/token')).length,2);
  assert.equal(f.connection.refreshToken(),'rotated-private');
  const other=new GoogleConnection({db:f.db,provider:'microsoft',scope:'company-b',clientId:'client',clientSecret:'server-secret',redirectUri:'https://example.test'});assert.equal(other.connected,false);
  f.connection.disconnect();await assert.rejects(f.api.listCalendars());assert.equal(other.connected,false);
});

test('Microsoft books through the shared workflow with authoritative readback and one event on retry',async t=>{
  const f=fixture(t);await f.connect();const now=Date.parse('2026-11-26T08:00:00Z'),service=new BookingService({db:f.db,calendar:f.api,now:()=>now});
  const context={callId:'test-call',agentId:'test-agent',profile:{id:'line',companyId:'company-a',bookingProvider:'microsoft',bookingEnabled:true,bookingCalendarId:'microsoft:demo',bookingService:'DEMO consultation',bookingDuration:30,bookingStart:'09:00',bookingEnd:'17:00',bookingWeekdays:'1,2,3,4,5',bookingLeadHours:0,bookingHorizonDays:30,timezone:'Europe/London'}};
  const slot=(await service.availability(context,{date:'2026-11-27'})).slots[0],input={slotToken:slot.token,confirmed:true,callerName:'Fictional customer',callbackNumber:'+447700900101'};
  const result=await service.book(context,input);assert.equal(result.status,'confirmed');assert.match(result.message,/Microsoft/);
  await service.book(context,input);assert.equal(f.events.length,1);
  const posted=JSON.parse(f.requests.find(r=>r.init.method==='POST'&&!r.url.includes('/token')).init.body);
  assert.equal(posted.attendees,undefined);assert.ok(posted.transactionId);assert.equal(posted.start.timeZone,'UTC');assert.equal(posted.isReminderOn,false);
  assert.equal((await f.api.busy('microsoft:demo',slot.start,slot.end)).length,1);
});

test('uncertain Microsoft POST is recovered by readback, never resent after restart',async t=>{
  const f=fixture(t);await f.connect();f.setUncertain();
  const event={id:'booking1',summary:'DEMO',description:'Test',start:{dateTime:'2026-11-27T10:00:00Z'},end:{dateTime:'2026-11-27T10:30:00Z'},extendedProperties:{private:{switchboardFingerprint:'a'.repeat(64)}}};
  await assert.rejects(f.api.insertEvent('microsoft:demo',event));assert.equal(f.events.length,1);
  const restarted=new MicrosoftCalendar({db:f.db,connection:f.connection,fetchImpl:f.api.fetch});
  assert.equal((await restarted.insertEvent('microsoft:demo',event)).status,'confirmed');assert.equal(f.events.length,1);
  f.events.length=0;await assert.rejects(restarted.insertEvent('microsoft:demo',event),e=>e.status===409);
  assert.equal(f.requests.filter(r=>r.init.method==='POST'&&!r.url.includes('/token')).length,1);
});

test('Microsoft refuses unsafe pagination, invalid busy times and late tokens after disconnect',async t=>{
  const f=fixture(t);await f.connect();await f.api.accessToken();
  f.api.fetch=async()=>Response.json({value:[],'@odata.nextLink':'https://attacker.example/steal'});
  await assert.rejects(f.api.listCalendars(),/unsafe paging/);
  f.api.fetch=async()=>Response.json({value:[{showAs:'busy',start:{dateTime:'bad',timeZone:'UTC'},end:{dateTime:'bad',timeZone:'UTC'}}]});
  await assert.rejects(f.api.busy('microsoft:demo','a','b'),/invalid event time/);
  f.api.token=null;f.api.fetch=async()=>{f.connection.disconnect();return Response.json({access_token:'late',refresh_token:'late',expires_in:3600});};
  await assert.rejects(f.api.accessToken());assert.equal(f.connection.connected,false);
});
