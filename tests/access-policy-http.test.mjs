import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createApp} from '../server.mjs';
import {Store} from '../src/store.mjs';
import {totp} from '../src/mfa.mjs';

test('enforced MFA permits enrolment but blocks private HTTP data until authenticator is proven',async t=>{
  const password='fictional policy test password',store=new Store(':memory:'),app=createApp({store,env:{HOST:'127.0.0.1',ADMIN_PASSWORD:password,ACCOUNT_ENCRYPTION_KEY:'44'.repeat(32),REQUIRE_MFA:'true'}});
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  t.after(async()=>{await app.sms.stop();app.server.closeAllConnections();await new Promise(r=>app.server.close(r));store.close();});
  let cookie='';const req=async(path,method='GET',body)=>{const response=await fetch(`http://127.0.0.1:${app.server.address().port}${path}`,{method,headers:{'Content-Type':'application/json',Cookie:cookie},...(body===undefined?{}:{body:JSON.stringify(body)})});if(response.headers.get('set-cookie')){const match=response.headers.get('set-cookie').match(/switchboard_session=[a-f0-9]{64}/);if(match)cookie=match[0];}return {status:response.status,body:await response.json()};};
  for(const path of ['/', '/welcome', '/app.js', '/site.js']){const publicPage=await fetch(`http://127.0.0.1:${app.server.address().port}${path}`);assert.equal(publicPage.status,200,path);}
  assert.equal((await req('/api/lines')).status,401);
  const login=await req('/api/login','POST',{password});assert.equal(login.body.enrollmentRequired,true);
  assert.equal((await req('/api/lines')).status,403);
  assert.equal((await req('/api/companies','POST',{companyName:'Blocked',email:'blocked@example.test'})).status,403);
  const status=await req('/api/status');assert.equal(status.body.enrollmentRequired,true);assert.equal(status.body.webhookUrl,undefined);
  const setup=await req('/api/account/security/setup','POST',{password});assert.equal(setup.status,200);
  const enabled=await req('/api/account/security/confirm','POST',{code:totp(app.mfa.decrypt('operator',store.db.prepare("SELECT secret FROM mfa_pending WHERE subject='operator'").get().secret),Math.floor(Date.now()/30000))});assert.equal(enabled.status,200);
  assert.equal((await req('/api/status')).body.enrollmentRequired,false);
  assert.equal((await req('/api/lines')).status,200);
  const again=await req('/api/login','POST',{password});assert.equal(again.body.mfaRequired,true);
});
