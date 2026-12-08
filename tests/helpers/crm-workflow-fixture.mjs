import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createHmac} from 'node:crypto';
import {Store} from '../../src/store.mjs';
import {createApp} from '../../server.mjs';
import {RetellProvider} from '../../src/retell.mjs';
import {createZohoConnector} from '../../src/connectors/crm.mjs';
import {AppError} from '../../src/validation.mjs';

export const demoLogin={email:'owner@northstar-hvac.example',password:'fictional demo company passphrase'};
const adminPassword='fictional local operator passphrase',providerKey='fictional-test-signing-key';
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
export function createZohoTransport(){
 const state={record:{id:'7000000000001',First_Name:'Alex',Last_Name:'Demo',Mobile:'+447700900001',Description:'Morning contact preferred',Private_Note:'Private team-only fixture note',Modified_Time:'2026-11-25T10:00:00+00:00'},calls:[],writes:0,mode:'normal'};
 const fetchImpl=async(raw,init={})=>{
  const url=new URL(raw),method=init.method||'GET';state.calls.push({method,path:url.pathname});
  if(url.href==='https://accounts.zoho.eu/oauth/v2/token')return json({access_token:'fictional-zoho-access',api_domain:'https://www.zohoapis.eu',expires_in:3600});
  assert.equal(url.origin,'https://www.zohoapis.eu','Fixture must never send a real network request');
  assert.equal(init.headers.Authorization,'Zoho-oauthtoken fictional-zoho-access');
  if(url.pathname==='/crm/v8/settings/fields')return json({fields:['First_Name','Last_Name','Mobile','Description','Private_Note'].map(api_name=>({api_name,field_label:api_name,data_type:api_name==='Mobile'?'phone':'text',visible:true,read_only:false,field_read_only:false,operation_type:{api_update:true}}))});
  if(url.pathname==='/crm/v8/Contacts' && method==='GET')return json({data:[state.record],info:{more_records:false}});
  assert.equal(url.pathname,'/crm/v8/Contacts/'+state.record.id);
  if(method==='GET')return json({data:[state.record]});
  assert.equal(method,'PUT');state.writes++;
  if(state.mode==='conflict' || init.headers['If-Unmodified-Since']!==state.record.Modified_Time)return json({code:'ALREADY_MODIFIED'},412);
  const input=JSON.parse(init.body);assert.deepEqual(input.trigger,[]);assert.equal(input.data[0].id,state.record.id);
  state.record={...state.record,...input.data[0],Modified_Time:new Date(Date.parse(state.record.Modified_Time)+1000).toISOString()};
  if(state.mode==='lost-response')throw new Error('Fictional transport lost the reply after accepting the update');
  return json({data:[{code:'SUCCESS',status:'success',details:{id:state.record.id}}]});
 };
 return {state,fetchImpl};
}

// Actual application request handler, genuine account cookies and signed provider requests.
// Only external services are substituted. No production authentication bypass is installed.
export function createWorkflowFixture({localBrowser=false,workspace=false}={}){
 const store=new Store(':memory:',{seed:false}),transport=createZohoTransport(),messages=[],events=new Map();
 const signatureProvider=new RetellProvider({apiKey:providerKey});
 const unavailable=()=>{throw new AppError(503,'This isolated demonstration cannot contact a live provider.');};
 const provider={verifyWebhook:signatureProvider.verifyWebhook.bind(signatureProvider),listVoices:async()=>[],listNumbers:async()=>[],prepare:unavailable,activate:unavailable,createWebCall:unavailable};
 const calendar={listCalendars:async()=>[{id:'northstar-demo-calendar',name:'Northstar demonstration appointments',timezone:'Europe/London'}],busy:async()=>[],getEvent:async(_,id)=>events.get(id)||null,insertEvent:async(_,event)=>{const saved={...event,status:'confirmed'};events.set(event.id,saved);return saved;}};
 const calendarConnection={configured:true,connected:true,begin:unavailable,finish:unavailable,disconnect(){this.connected=false;}};
 const app=createApp({store,provider,calendar,googleConnection:calendarConnection,smsSender:{configured:true,send:async(to,body)=>{messages.push({to,body});return {status:'accepted'};}},connectorAdapters:{zoho:options=>createZohoConnector({...options,fetchImpl:transport.fetchImpl})},env:{HOST:'127.0.0.1',ADMIN_PASSWORD:adminPassword,RETELL_API_KEY:providerKey,...(!localBrowser?{PUBLIC_BASE_URL:'https://switchboard.example'}:{}),CONNECTOR_ENCRYPTION_KEY:'31'.repeat(32)}});
 if(localBrowser)app.customers.baseUrl='http://127.0.0.1';
 const handler=app.server.listeners('request')[0];let cookie='',company,line;
 async function request(path,method='GET',data,options={}){
  const raw=data===undefined?'':JSON.stringify(data),req=Readable.from(raw?[Buffer.from(raw)]:[]),headers={host:'127.0.0.1','content-type':'application/json',...(options.cookie??cookie ? {cookie:options.cookie??cookie}:{}),...options.headers};
  Object.assign(req,{url:path,method,headers,socket:{remoteAddress:'127.0.0.1'}});
  const result={headers:{}},res={setHeader(name,value){result.headers[name.toLowerCase()]=value;},writeHead(status,values={}){result.status=status;Object.assign(result.headers,Object.fromEntries(Object.entries(values).map(([k,v])=>[k.toLowerCase(),v])));},end(body){result.body=body?JSON.parse(body):null;}};
  await handler(req,res);return result;
 }
 async function checked(path,method,data,options){const result=await request(path,method,data,options);assert.ok(result.status>=200&&result.status<300,`${method||'GET'} ${path}: ${JSON.stringify(result)}`);return result;}
 const fixture={app,store,transport,messages,events,calendar,request,checked,get cookie(){return cookie;},get line(){return store.line(line.id);},get company(){return company;},get base(){return '/api/lines/'+line.id;},call(id='northstar-demo-call'){return {call_id:id,agent_id:'northstar-fixture-agent',call_type:'phone_call',direction:'inbound',call_status:'ongoing',from_number:'+447700900001'};},async close(){await app.email.stop();await app.sms.stop();store.close();}};
 fixture.tool=async(path,name,args={},call=fixture.call(),valid=true)=>{
  const input={name,args,call},stamp=Date.now(),signature=`v=${stamp},d=${createHmac('sha256',providerKey).update(JSON.stringify(input)+stamp).digest('hex')}`;
  return request('/api/tools/'+path,'POST',input,{cookie:'',headers:{'x-retell-signature':valid?signature:'invalid'}});
 };
 fixture.webhook=async event=>{
  const stamp=Date.now(),signature=`v=${stamp},d=${createHmac('sha256',providerKey).update(JSON.stringify(event)+stamp).digest('hex')}`;
  return request('/api/webhooks/retell','POST',event,{cookie:'',headers:{'x-retell-signature':signature}});
 };
 fixture.verify=async(call=fixture.call())=>{
  const access=await fixture.tool('customers/access','request_customer_access',{mode:'existing',customerReference:fixture.customer?.reference || transport.state.record.id,confirmed:true},call);assert.equal(access.status,200,JSON.stringify(access));
  const token=messages.at(-1).body.match(/\/verify#([a-f0-9]{64})/)[1];
  const approval=await checked('/api/identity/approval','POST',{token,confirmed:true},{cookie:''});assert.equal(approval.body.status,'verified');return call;
 };
 fixture.onboard=async()=>{
  const login=await checked('/api/login','POST',{password:adminPassword});cookie=login.headers['set-cookie'].split(';')[0];
  const created=await checked('/api/companies','POST',{companyName:'Northstar HVAC Demo',email:demoLogin.email});({company,line}=created.body);
  const token=new URL(created.body.inviteUrl).hash.slice(1),accepted=await checked('/api/accounts/accept','POST',{token,password:demoLogin.password});cookie=accepted.headers['set-cookie'].split(';')[0];
  const runtime=app.calendarFor(company.id);runtime.googleConnection={...calendarConnection};runtime.calendar=calendar;runtime.booking.calendar=calendar;runtime.approvedJobs.calendar=calendar;
  if(workspace){
   await checked(fixture.base+'/workspace/setup','POST',{revision:fixture.line.revision});
   await checked(fixture.base,'PUT',{revision:fixture.line.revision,customerRecordsEnabled:true,customerFields:fixture.line.customerFields.map(field=>({...field,writable:field.key==='preference'})),bookingEnabled:true,bookingCalendarId:'northstar-demo-calendar',bookingService:'HVAC telephone assessment',bookingDuration:30,bookingWeekdays:'1,2,3,4,5,6,7',bookingLeadHours:0,emailMode:'simulated'});
   fixture.customer=(await checked(fixture.base+'/workspace/customers','POST',{version:0,phone:'+447700900001',fields:{name:'Alex Demo',email:'alex@example.test',address:'1 Fictional Lane',preference:'Phone',service_request:'Boiler service enquiry',access_notes:'Ring the bell'}})).body.customer;
   const profile=fixture.line;store.setPrepared(profile.id,{agentId:'northstar-fixture-agent',revision:profile.revision,version:0});
   return fixture;
  }
  await checked(fixture.base+'/connection','POST',{revision:fixture.line.revision,kind:'zoho',label:'Northstar fictional Zoho',credentials:{clientId:'fictional-id',clientSecret:'fictional-secret',refreshToken:'fictional-refresh'},config:{region:'eu',fields:['First_Name','Last_Name','Mobile','Description','Private_Note']}});
  const customerFields=[{key:'first_name',source:'First_Name',label:'First name',readable:true,writable:false},{key:'last_name',source:'Last_Name',label:'Last name',readable:true,writable:false},{key:'preference',source:'Description',label:'Contact preference',readable:true,writable:false},{key:'private',source:'Private_Note',label:'Team note',readable:false,writable:false}];
  await checked(fixture.base,'PUT',{revision:fixture.line.revision,customerRecordsEnabled:true,customerReferenceColumn:'Source record ID',customerPhoneColumn:'Mobile',customerFields,bookingEnabled:true,bookingCalendarId:'northstar-demo-calendar',bookingService:'HVAC assessment call',bookingWeekdays:'1,2,3,4,5,6,7',bookingLeadHours:0});
  const preview=await checked(fixture.base+'/connection/sync','POST',{revision:fixture.line.revision});assert.equal(preview.body.count,1);assert.equal(app.customers.count(line.id),0);
  await checked(fixture.base+'/connection/sync','POST',{revision:fixture.line.revision,confirmed:true,digest:preview.body.digest});
  await checked(fixture.base+'/connection/writes','POST',{revision:fixture.line.revision,enabled:true,allowedFields:['Description']});
  await checked(fixture.base,'PUT',{revision:fixture.line.revision,customerFields:customerFields.map(field=>({...field,writable:field.key==='preference'}))});
  const profile=fixture.line;store.setPrepared(profile.id,{agentId:'northstar-fixture-agent',revision:profile.revision,version:0,customerConnectionId:app.connections.preparation(profile),customerConnectionWriteRevision:profile.customerConnectionWriteRevision});
  return fixture;
 };
 return fixture;
}
