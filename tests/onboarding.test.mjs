import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../src/store.mjs';
import { createApp } from '../server.mjs';
import { googleScopes } from '../src/google-auth.mjs';
const password='a fictional company passphrase';
async function fixture(t) {
 const store=new Store(':memory:');
 const app=createApp({store,env:{HOST:'127.0.0.1',ADMIN_PASSWORD:'fictional operator password',GOOGLE_CLIENT_ID:'client',GOOGLE_CLIENT_SECRET:'secret',RETELL_API_KEY:'fake',SMS_AUTOMATIC_TEST_NUMBER:'+447700900123'},provider:{verifyWebhook:(_,sig)=>sig==='valid',listVoices:async()=>[],listNumbers:async()=>[{phone_number:'+442079460099'}]}});
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');const origin=`http://127.0.0.1:${app.server.address().port}`;
 t.after(async()=>{await app.sms.stop();app.server.closeAllConnections();await new Promise(resolve=>app.server.close(resolve));store.close();});
 async function request(path,method='GET',input,cookie='') {
  const res=await fetch(origin+path,{method,redirect:'manual',headers:{Cookie:cookie,...(input===undefined?{}:{'Content-Type':'application/json'})},body:input===undefined?undefined:JSON.stringify(input)});
  return {status:res.status,body:await res.json().catch(()=>null),headers:res.headers};
 }
 const admin=(await request('/api/login','POST',{password:'fictional operator password'})).headers.get('set-cookie').split(';')[0];
 async function company(name) {
  const created=await request('/api/companies','POST',{companyName:name,email:name.toLowerCase()+'@example.test'},admin);assert.equal(created.status,201);
  const token=new URL(created.body.inviteUrl).hash.slice(1),accepted=await request('/api/accounts/accept','POST',{token,password});assert.equal(accepted.status,200);
  return {...created.body,cookie:accepted.headers.get('set-cookie').split(';')[0]};
 }
 return {...app,request,admin,origin,company};
}
test('provider usage totals require operator access and line filters cannot expose another company',async t=>{
 const f=await fixture(t),a=await f.company('UsageAlpha'),b=await f.company('UsageBravo');
 f.store.setPrepared(a.line.id,{agentId:'usage-alpha',revision:1,version:0});
 f.store.setPrepared(b.line.id,{agentId:'usage-bravo',revision:1,version:0});
 for(const [agent_id,combined_cost] of [['usage-alpha',1.5],['usage-bravo',7]]) f.store.recordCall({event:'call_analyzed',call:{call_id:agent_id,agent_id,duration_ms:1000,call_cost:{combined_cost}}});
 assert.equal((await f.request('/api/usage')).status,401);
 assert.equal((await f.request('/api/usage','GET',undefined,a.cookie)).status,403);
 assert.equal((await f.request('/api/usage?lineId='+a.line.id,'GET',undefined,a.cookie)).status,403);
 assert.equal((await f.request('/api/usage?lineId='+b.line.id,'GET',undefined,a.cookie)).status,404);
 const own=(await f.request('/api/calls?lineId='+a.line.id,'GET',undefined,a.cookie)).body.calls;
 assert.equal(own.length,1);assert.equal(own[0].usage.retellCostUsdCents,1.5);
 const all=await f.request('/api/usage','GET',undefined,f.admin);assert.equal(all.status,200);assert.equal(all.body.totals.totalRetellCostUsdCents,8.5);
 const filtered=await f.request('/api/usage?lineId='+a.line.id,'GET',undefined,f.admin);assert.equal(filtered.status,200);
 assert.equal(filtered.body.totals.totalRetellCostUsdCents,1.5);assert.equal(filtered.body.companies.length,1);assert.equal(filtered.body.companies[0].companyId,a.company.id);
});
test('company authentication scopes every line resource, job, call and administrative action',async t=>{
 const f=await fixture(t),a=await f.company('Alpha'),b=await f.company('Bravo');
 assert.equal((await f.request('/api/lines')).status,401);
 assert.deepEqual((await f.request('/api/lines','GET',undefined,a.cookie)).body.lines.map(l=>l.id),[a.line.id]);
 assert.equal((await f.request('/api/status','GET',undefined,a.cookie)).body.companyName,'Alpha');
 for(const suffix of ['', '/prompt','/brain','/brain/export','/brain/entries/x/history','/brain/observations','/customers','/demo']) {
  assert.equal((await f.request(`/api/lines/${b.line.id}${suffix}`,'GET',undefined,a.cookie)).status,404,suffix);
 }
 for(const [suffix,method,input] of [['','PUT',{revision:1,instructions:'changed'}],['/customers/import','POST',{}],['/customers/inspect','POST',{}],['/brain/entries','POST',{}],['/brain/entries/x','PUT',{}],['/brain/observations/x/dismiss','POST',{}],['/activate','POST',{}]]) {
  assert.equal((await f.request(`/api/lines/${b.line.id}${suffix}`,method,input,a.cookie)).status,404,suffix);
 }
 for(const path of ['/api/jobs','/api/calls','/api/approved-jobs']) {
  assert.equal((await f.request(path,'GET',undefined,a.cookie)).status,400);
  assert.equal((await f.request(path+'?lineId='+b.line.id,'GET',undefined,a.cookie)).status,404);
  assert.equal((await f.request(path+'?lineId='+a.line.id,'GET',undefined,a.cookie)).status,200);
 }
 f.store.setPrepared(b.line.id,{agentId:'bravo-agent',revision:1,version:0});
 f.store.recordCall({event:'call_analyzed',call:{call_id:'bravo-call',agent_id:'bravo-agent',call_type:'phone_call',direction:'inbound',call_analysis:{custom_analysis_data:{request:'private bravo request'}}}});
 for(const [suffix,method] of [['','GET'],['','PUT'],['/approval','POST']])assert.equal((await f.request('/api/jobs/bravo-call'+suffix,method,method==='GET'?undefined:{},a.cookie)).status,404);
 assert.equal((await f.request('/api/jobs/bravo-call','GET',undefined,b.cookie)).status,200);
 assert.equal((await f.request('/api/companies','GET',undefined,a.cookie)).status,403);
 assert.equal((await f.request('/api/companies','POST',{companyName:'hack',email:'hack@example.test'},a.cookie)).status,403);
 assert.equal((await f.request(`/api/companies/${b.company.id}/invite`,'POST',{},a.cookie)).status,403);
 assert.deepEqual((await f.request('/api/numbers','GET',undefined,a.cookie)).body.numbers,[]);
 for(const key of ['companyId','phoneNumber','demoDataset'])assert.equal((await f.request(`/api/lines/${a.line.id}`,'PUT',{revision:1,[key]:key==='companyId'?b.company.id:key==='phoneNumber'?'+442079460099':'hvac'},a.cookie)).status,403);
 for(const action of ['prepare','web-call','activate','rollback'])assert.equal((await f.request(`/api/lines/${a.line.id}/${action}`,'POST',{revision:1},a.cookie)).status,403);
 const updated=await f.request(`/api/lines/${a.line.id}`,'PUT',{revision:1,instructions:'Ask before booking.',smsEnabled:true},a.cookie);assert.equal(updated.status,200);assert.equal(updated.body.line.live,null);assert.equal(updated.body.line.companyId,a.company.id);
 assert.equal(f.store.line(b.line.id).instructions,'');
 const newLine=await f.request('/api/lines','POST',{companyId:b.company.id,name:'Second'},a.cookie);assert.equal(newLine.body.line.companyId,a.company.id);
 assert.equal((await f.request('/api/lines','GET',undefined, f.admin)).body.lines.length,5);
 const prompt=(await f.request(`/api/lines/${a.line.id}/prompt`,'GET',undefined,a.cookie)).body.prompt;assert.ok(!prompt.includes('+447700900123'));
 const login=await f.request('/api/login','POST',{email:'alpha@example.test',password});assert.equal(login.status,200);
 assert.equal((await f.request('/api/logout','POST',{},a.cookie)).status,200);assert.equal((await f.request('/api/lines','GET',undefined,a.cookie)).status,401);
});
test('company owner can configure, preview and confirm CSV data without changing another company',async t=>{
 const f=await fixture(t),a=await f.company('Alpha'),b=await f.company('Bravo');
 const updated=await f.request(`/api/lines/${a.line.id}`,'PUT',{revision:1,customerRecordsEnabled:true,customerReferenceColumn:'ref',customerPhoneColumn:'mobile',customerFields:[{key:'name',source:'name',label:'Name',readable:true,writable:false}]},a.cookie);assert.equal(updated.status,200);
 const input={revision:updated.body.line.revision,format:'csv',data:'ref,mobile,name\nA1,+447700900123,Alex Example'};
 const preview=await f.request(`/api/lines/${a.line.id}/customers/import`,'POST',input,a.cookie);assert.equal(preview.status,200);
 const imported=await f.request(`/api/lines/${a.line.id}/customers/import`,'POST',{...input,confirmed:true,digest:preview.body.digest},a.cookie);assert.equal(imported.status,200);assert.equal(imported.body.count,1);
 assert.equal((await f.request(`/api/lines/${a.line.id}/customers`,'GET',undefined,a.cookie)).body.count,1);
 assert.equal((await f.request(`/api/lines/${b.line.id}/customers`,'GET',undefined,b.cookie)).body.count,0);
});
test('OAuth selects company from session and authorised line, preserves legacy, and rejects revoked flows',async t=>{
 const f=await fixture(t),a=await f.company('Alpha'),b=await f.company('Bravo'),ra=f.calendarFor(a.company.id),rb=f.calendarFor(b.company.id),legacy=f.calendarFor();
 for(const [runtime,value] of [[ra,'alpha-token'],[rb,'bravo-token'],[legacy,'legacy-token']])runtime.googleConnection.fetch=async()=>new Response(JSON.stringify({scope:googleScopes.join(' '),refresh_token:value}));
 const legacyFlow=legacy.googleConnection.begin('local');await legacy.googleConnection.finish({state:legacyFlow.state,cookie:legacyFlow.state,code:'test',sessionValid:()=>true});
 assert.equal((await f.request('/api/calendar/status','GET',undefined,a.cookie)).body.connected,false);
 assert.equal((await f.request('/api/calendar/status?lineId='+b.line.id,'GET',undefined,a.cookie)).status,404);
 async function begin(owner){const r=await f.request('/api/calendar/connect?lineId='+owner.line.id,'POST',{},owner.cookie);assert.equal(r.status,200);return new URL(r.body.url).searchParams.get('state');}
 async function finish(state){return f.request(`/api/calendar/oauth/callback?state=${state}&code=fictional-code`,'GET',undefined,'switchboard_google='+state);}
 const state=await begin(a);assert.equal((await finish(state)).headers.get('location'),`/?calendar=connected&lineId=${a.line.id}`);
 assert.equal(ra.googleConnection.refreshToken(),'alpha-token');assert.equal(rb.googleConnection.connected,false);assert.equal(legacy.googleConnection.refreshToken(),'legacy-token');
 assert.match((await finish(state)).headers.get('location'),/calendar=error/);
 const bState=await begin(b);await f.request('/api/logout','POST',{},b.cookie);assert.match((await finish(bState)).headers.get('location'),/calendar=error/);assert.equal(rb.googleConnection.connected,false);
 assert.equal((await f.request('/api/calendar/disconnect?lineId='+b.line.id,'POST',{},a.cookie)).status,404);
 assert.equal((await f.request('/api/calendar/disconnect','POST',{},a.cookie)).status,200);assert.equal(ra.googleConnection.connected,false);assert.equal(legacy.googleConnection.connected,true);
});
test('signed booking tools choose calendar from immutable agent ownership, ignoring request company IDs',async t=>{
 const f=await fixture(t),a=await f.company('Alpha'),b=await f.company('Bravo');
 const profile=f.store.update(a.line.id,{revision:1,bookingEnabled:true,bookingCalendarId:'alpha-calendar'});
 f.store.setPrepared(profile.id,{agentId:'alpha-voice',revision:profile.revision,version:0});
 assert.equal(f.store.profileSnapshot('alpha-voice').companyId,a.company.id);
 const runtime=f.calendarFor(a.company.id);runtime.googleConnection={connected:true};runtime.booking.availability=async ctx=>({companyId:ctx.profile.companyId});
 const response=await fetch(f.origin+'/api/tools/calendar/availability',{method:'POST',headers:{'Content-Type':'application/json','x-retell-signature':'valid'},body:JSON.stringify({name:'check_availability',call:{agent_id:'alpha-voice',call_id:'call-a',call_type:'phone_call',call_status:'ongoing'},args:{companyId:b.company.id,lineId:b.line.id}})});
 assert.equal(response.status,200);assert.equal((await response.json()).companyId,a.company.id);
 assert.equal(runtime.booking.locks,f.calendarFor(b.company.id).booking.locks);
});
