import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {Store} from '../src/store.mjs';
import {createApp} from '../server.mjs';

async function fixture(t) {
  const store=new Store(':memory:');
  const app=createApp({store,env:{HOST:'127.0.0.1',ADMIN_PASSWORD:'operator fixture password',GOOGLE_CLIENT_ID:'fixture-client',GOOGLE_CLIENT_SECRET:'fixture-secret',RETELL_API_KEY:'fixture-key'},provider:{verifyWebhook:(_,signature)=>signature==='fixture-signature'}});
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  t.after(async()=>{await app.email.stop();await app.sms.stop();app.server.closeAllConnections();await new Promise(resolve=>app.server.close(resolve));store.close();});
  async function request(path,{method='GET',body,cookie='',signature}={}) {
    const response=await fetch(`http://127.0.0.1:${app.server.address().port}${path}`,{method,redirect:'manual',headers:{Cookie:cookie,...(body?{'Content-Type':'application/json'}:{}),...(signature?{'x-retell-signature':signature}:{})},body:body?JSON.stringify(body):undefined});
    return {status:response.status,headers:response.headers,body:await response.json().catch(()=>null)};
  }
  const admin=(await request('/api/login',{method:'POST',body:{password:'operator fixture password'}})).headers.get('set-cookie').split(';')[0];
  async function company(name) {
    const result=await request('/api/companies',{method:'POST',cookie:admin,body:{companyName:name,email:name+'@example.test'}});
    assert.equal(result.status,201);
    const accepted=await request('/api/accounts/accept',{method:'POST',body:{token:new URL(result.body.inviteUrl).hash.slice(1),password:'company fixture password'}});
    assert.equal(accepted.status,200);
    return {...result.body,cookie:accepted.headers.get('set-cookie').split(';')[0]};
  }
  return {...app,request,company};
}

test('email endpoints isolate companies and OAuth cannot cross calendar purpose or revoked sessions',async t=>{
  const f=await fixture(t),a=await f.company('alpha'),b=await f.company('bravo');
  const emailStatus=async()=> (await f.request(`/api/lines/${a.line.id}/operations`,{cookie:a.cookie})).body.components.find(component=>component.component==='email');
  assert.equal((await emailStatus()).state,'unconfigured');
  for(const endpoint of ['status','outbox','connect','disconnect']) {
    const options={cookie:a.cookie,...(['connect','disconnect'].includes(endpoint)?{method:'POST',body:{}}:{})};
    assert.equal((await f.request('/api/email/'+endpoint,options)).status,400);
    assert.equal((await f.request('/api/email/'+endpoint+'?lineId='+b.line.id,options)).status,404);
  }
  const mail=f.mailboxFor(a.company.id).googleConnection;
  let exchanges=0;mail.fetch=async()=>{exchanges++;return Response.json({scope:mail.scopes.join(' '),refresh_token:'fictional-mail-token'});};
  const begin=async owner=>{
    const r=await f.request('/api/email/connect?lineId='+owner.line.id,{method:'POST',body:{},cookie:owner.cookie});assert.equal(r.status,200);
    const url=new URL(r.body.url);assert.match(url.searchParams.get('scope'),/gmail.send/);assert.doesNotMatch(url.searchParams.get('scope'),/calendar|gmail.read/);
    return url.searchParams.get('state');
  };
  const finish=(state,path='/api/email/oauth/callback')=>f.request(`${path}?state=${state}&code=fictional-code`,{cookie:'switchboard_email='+state});
  const wrong=await begin(a);assert.match((await finish(wrong,'/api/calendar/oauth/callback')).headers.get('location'),/calendar=error/);assert.equal(exchanges,0);
  const state=await begin(a);assert.equal((await finish(state)).headers.get('location'),`/?email=connected&lineId=${a.line.id}`);
  assert.equal(mail.connected,true);assert.equal(f.calendarFor(a.company.id).googleConnection.connected,false);assert.equal(f.mailboxFor(b.company.id).googleConnection.connected,false);
  f.store.update(a.line.id,{revision:1,emailMode:'live'});
  assert.equal((await emailStatus()).state,'unknown','an authorised mailbox alone does not prove successful sending');
  assert.match((await finish(state)).headers.get('location'),/email=error/);assert.equal(exchanges,1);
  const revoked=await begin(b);await f.request('/api/logout',{method:'POST',body:{},cookie:b.cookie});assert.match((await finish(revoked)).headers.get('location'),/email=error/);
  assert.equal((await f.request('/api/email/status?lineId='+a.line.id,{cookie:a.cookie})).body.connected,true);
});

test('signed phone request to analysed webhook produces one tenant-scoped demo email',async t=>{
  const f=await fixture(t),a=await f.company('alpha'),b=await f.company('bravo');
  const profile=f.store.update(a.line.id,{revision:1,emailMode:'simulated',emailInformation:'Fictional HVAC office: Monday to Friday, 9am to 5pm.'});
  f.store.setPrepared(profile.id,{agentId:'alpha-email-agent',revision:profile.revision,version:0});
  const call={call_id:'email-http-demo',agent_id:'alpha-email-agent',call_type:'phone_call',direction:'inbound',call_status:'ongoing'};
  const body={name:'request_email',call,args:{cancel:false,confirmed:true,email:'demo@example.test',kind:'information',companyId:b.company.id}};
  const post=(path,body,signature='fixture-signature')=>f.request(path,{method:'POST',body,signature});
  assert.equal((await post('/api/tools/email/request',body,'invalid')).status,401);
  assert.equal((await post('/api/tools/email/request',body)).body.status,'simulated_request');
  assert.equal(f.email.get(call.call_id).companyId,a.company.id);
  const event={event:'call_analyzed',call:{...call,call_status:'ended',end_timestamp:Date.now(),call_analysis:{custom_analysis_data:{email_topic:'office opening hours'}}}};
  assert.equal((await post('/api/webhooks/retell',event)).status,200);await f.email.run();
  assert.equal((await post('/api/webhooks/retell',event)).status,200);await f.email.run();
  const log=await f.request('/api/email/outbox?lineId='+a.line.id,{cookie:a.cookie});assert.equal(log.body.items.length,1);assert.equal(log.body.items[0].status,'simulated');assert.equal(log.body.items[0].body,profile.emailInformation);
  assert.deepEqual((await f.request('/api/email/outbox?lineId='+b.line.id,{cookie:b.cookie})).body.items,[]);
  assert.equal((await post('/api/tools/email/request',body)).status,403);
});
