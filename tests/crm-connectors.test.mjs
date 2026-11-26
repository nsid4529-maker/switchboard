import test from 'node:test';
import assert from 'node:assert/strict';
import { createHubSpotConnector, createZohoConnector } from '../src/connectors/crm.mjs';

const oldVersion='2026-11-25T10:00:00.000Z',newVersion='2026-11-25T10:01:00.000Z';
const hsCredentials={accessToken:'fake-hubspot-secret'};
const zCredentials={clientId:'fake-client',clientSecret:'fake-secret',refreshToken:'fake-refresh'};
const hsRow=(phone='020 7946 0991',updatedAt=oldVersion)=>({id:'123',properties:{phone,email:'demo@example.test',secret:'never expose'},updatedAt,archived:false});
const zRow=(Phone='020 7946 0991',Modified_Time=oldVersion)=>({id:'123',Phone,Email:'demo@example.test',Modified_Time,Unselected:'never expose'});
const hsMeta={results:[{name:'phone',label:'Telephone',type:'string',modificationMetadata:{readOnlyValue:false}},{name:'email',type:'string',modificationMetadata:{readOnlyValue:true}},{name:'hidden_field',type:'string',hidden:true}]};
const zMeta={fields:[{api_name:'Phone',field_label:'Telephone',data_type:'phone',visible:true,crypt:null,private:{restricted:false},operation_type:{api_update:true},read_only:false,field_read_only:false},{api_name:'Email',data_type:'email',visible:true,operation_type:{api_update:true},read_only:true,field_read_only:false}]};
const auth={access_token:'fake-access',expires_in:3600,api_domain:'https://www.zohoapis.eu'};
function scripted(...responses) {
  const calls=[];
  return {calls,fetchImpl:async(url,init)=>{
    calls.push({url:new URL(url),init});
    assert.equal(init.redirect,'error');assert.ok(init.signal instanceof AbortSignal);
    assert.ok(responses.length,'Unexpected extra HTTP call');
    const next=responses.shift();
    if(next instanceof Error)throw next;
    if(next instanceof Response)return next;
    return Response.json(next);
  }};
}
const status=expected=>error=>error.status===expected;
const hs=(mock,config={})=>createHubSpotConnector({credentials:hsCredentials,config:{fields:['phone','email'],...config},fetchImpl:mock.fetchImpl});
const zoho=(mock,config={})=>createZohoConnector({credentials:zCredentials,config:{region:'eu',fields:['Phone','Email'],...config},fetchImpl:mock.fetchImpl});

test('HubSpot preserves identity and raw selected fields, and constructs its own pagination URL',async()=>{
  const mock=scripted({results:[hsRow()],paging:{next:{after:'124',link:'https://attacker.invalid/steal'}}},{results:[]});
  const connector=hs(mock);
  const first=await connector.list({limit:1});
  assert.deepEqual(first,{records:[{id:'123',fields:{phone:'020 7946 0991',email:'demo@example.test'},version:oldVersion}],nextCursor:'124'});
  assert.deepEqual(await connector.list({cursor:first.nextCursor,limit:1}),{records:[],nextCursor:null});
  assert.equal(mock.calls[1].url.origin,'https://api.hubapi.com');assert.equal(mock.calls[1].url.searchParams.get('after'),'124');
  assert.equal(mock.calls[0].init.headers.Authorization,'Bearer fake-hubspot-secret');
});

test('HubSpot metadata excludes hidden fields and respects provider read-only flags',async()=>{
  const mock=scripted(hsMeta);
  const result=await hs(mock,{writableFields:['phone','email']}).inspect();
  assert.equal(result.conditionalUpdates,false);
  assert.deepEqual(result.fields.map(x=>[x.key,x.writable]),[['phone',true],['email',false]]);
});

test('HubSpot updates require explicit non-atomic opt-in before any HTTP request',async()=>{
  const mock=scripted();await assert.rejects(hs(mock,{writableFields:['phone']}).update('123',{changes:{phone:'new'},expectedVersion:oldVersion}),status(403));assert.equal(mock.calls.length,0);
});

test('HubSpot blocks stale versions without sending a write',async()=>{
  const mock=scripted(hsMeta,hsRow('original',newVersion));
  await assert.rejects(hs(mock,{writableFields:['phone'],allowNonAtomicUpdates:true}).update('123',{changes:{phone:'new'},expectedVersion:oldVersion}),status(409));
  assert.equal(mock.calls.length,2);assert.ok(mock.calls.every(x=>!x.init.method));
});

test('HubSpot sends only approved changes and reads back before confirming',async()=>{
  const mock=scripted(hsMeta,hsRow(),{id:'123'},hsRow('020 7946 0992',newVersion));
  const result=await hs(mock,{writableFields:['phone'],allowNonAtomicUpdates:true}).update('123',{changes:{phone:'020 7946 0992'},expectedVersion:oldVersion});
  assert.equal(result.version,newVersion);assert.equal(mock.calls[2].init.method,'PATCH');
  assert.deepEqual(JSON.parse(mock.calls[2].init.body),{properties:{phone:'020 7946 0992'}});
});

test('HubSpot refuses nonapproved fields, wrong record responses and silently truncated data',async()=>{
  const mock=scripted(hsMeta);
  await assert.rejects(hs(mock,{writableFields:['phone'],allowNonAtomicUpdates:true}).update('123',{changes:{email:'new@example.test'},expectedVersion:oldVersion}),status(403));
  await assert.rejects(hs(scripted({...hsRow(),id:'999'})).read('123'),status(502));
  await assert.rejects(hs(scripted(hsRow('x'.repeat(1001)))).read('123'),status(400));
  await assert.rejects(hs(scripted(hsRow({lookup:'not a scalar'}))).read('123'),status(400));
});

test('configuration and identifiers reject arbitrary origins or traversal without HTTP',async()=>{
  const mock=scripted();
  assert.throws(()=>zoho(mock,{region:'https://attacker.invalid'}),status(400));
  assert.throws(()=>hs(mock,{fields:['__proto__']}),status(400));
  assert.throws(()=>hs(mock,{writableFields:['other']}),status(400));
  await assert.rejects(hs(mock).read('../123'),status(400));
  await assert.rejects(hs(mock).list({limit:101}),status(400));
  await assert.rejects(zoho(mock).list({cursor:'bad\nvalue'}),status(400));
  assert.equal(mock.calls.length,0);
});

test('Zoho uses region-specific refresh credentials, token cache and bounded pagination',async()=>{
  const mock=scripted(auth,{data:[zRow()],info:{more_records:true,next_page_token:'next-page'}},{data:[],info:{more_records:false}});
  const connector=zoho(mock);const page=await connector.list({limit:1});
  assert.deepEqual(page,{records:[{id:'123',fields:{Phone:'020 7946 0991',Email:'demo@example.test'},version:oldVersion}],nextCursor:'next-page'});
  await connector.list({cursor:page.nextCursor,limit:1});
  assert.equal(mock.calls.length,3);assert.equal(mock.calls[0].url.href,'https://accounts.zoho.eu/oauth/v2/token');
  assert.equal(mock.calls[0].init.body.get('grant_type'),'refresh_token');assert.equal(mock.calls[0].init.body.get('refresh_token'),'fake-refresh');
  assert.equal(mock.calls[1].init.headers.Authorization,'Zoho-oauthtoken fake-access');
  assert.equal(mock.calls[2].url.searchParams.get('page_token'),'next-page');
  assert.equal(mock.calls[1].url.searchParams.get('fields'),'Phone,Email,Modified_Time');
});

test('Zoho rejects unexpected OAuth api_domain and redacts token errors',async()=>{
  for(const body of [{...auth,api_domain:'https://attacker.invalid'},{error:'fake-secret echoed'}]) {
    const mock=scripted(body);await assert.rejects(zoho(mock).read('123'),error=>error.status===503&&!error.message.includes('fake-secret'));assert.equal(mock.calls.length,1);
  }
});

test('Zoho conditional update uses a checked version and verifies its resulting values',async()=>{
  const mock=scripted(auth,zMeta,{data:[zRow()]},{data:[{status:'success',code:'SUCCESS',details:{id:'123'}}]},{data:[zRow('020 7946 0992',newVersion)]});
  const result=await zoho(mock,{writableFields:['Phone']}).update('123',{changes:{Phone:'020 7946 0992'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'}});
  assert.equal(result.version,newVersion);
  assert.equal(mock.calls[3].init.method,'PUT');assert.equal(mock.calls[3].init.headers['If-Unmodified-Since'],oldVersion);
  assert.deepEqual(JSON.parse(mock.calls[3].init.body),{data:[{Phone:'020 7946 0992',id:'123'}],trigger:[],skip_feature_execution:[{name:'cadences'}]});
});

test('Zoho 412 and successful HTTP with item errors never count as successful writes',async()=>{
  for(const result of [new Response('sensitive provider payload',{status:412}),{data:[{status:'error',code:'INVALID_DATA',message:'sensitive provider payload'}]}]) {
    const mock=scripted(auth,zMeta,{data:[zRow()]},result);
    await assert.rejects(zoho(mock,{writableFields:['Phone']}).update('123',{changes:{Phone:'new'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'}}),error=>[400,409,502].includes(error.status)&&!error.message.includes('sensitive'));
    assert.equal(mock.calls.length,4);
  }
});

test('Zoho read-only and restricted fields fail closed',async()=>{
  const mock=scripted(auth,zMeta);await assert.rejects(zoho(mock,{writableFields:['Email']}).update('123',{changes:{Email:'x@example.test'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'}}),status(403));
  const restricted=structuredClone(zMeta);restricted.fields[0].private.restricted=true;
  await assert.rejects(zoho(scripted(auth,restricted)).inspect(),status(400));
});

test('unconfirmed writes are never retried and raw transport errors are redacted',async()=>{
  const mock=scripted(hsMeta,hsRow(),new Error('fake-hubspot-secret leaked'));
  await assert.rejects(hs(mock,{writableFields:['phone'],allowNonAtomicUpdates:true}).update('123',{changes:{phone:'new'},expectedVersion:oldVersion}),error=>error.status===502&&error.message.includes('Check the CRM')&&!error.message.includes('secret'));
  assert.equal(mock.calls.length,3);
});

test('provider authentication failure stays distinct from the Switchboard login and is redacted',async()=>{
  await assert.rejects(hs(scripted(new Response('fake-hubspot-secret',{status:401}))).read('123'),error=>error.status===503&&!error.message.includes('fake-'));
});

test('readback mismatch is a conflict, and incomplete pagination is not reported as complete',async()=>{
  const mock=scripted(hsMeta,hsRow(),{id:'123'},hsRow('provider-overridden',newVersion));
  await assert.rejects(hs(mock,{writableFields:['phone'],allowNonAtomicUpdates:true}).update('123',{changes:{phone:'new'},expectedVersion:oldVersion}),status(409));
  await assert.rejects(zoho(scripted(auth,{data:[zRow()],info:{more_records:true}})).list(),status(502));
  await assert.rejects(hs(scripted({results:[],paging:{next:{after:'loop'}}})).list({cursor:'loop'}),status(502));
});

test('missing pagination status and oversized responses fail instead of importing incomplete data',async()=>{
  await assert.rejects(zoho(scripted(auth,{data:[zRow()],info:{}})).list(),status(502));
  await assert.rejects(hs(scripted({results:[],paging:{next:{link:'https://attacker.invalid'}}})).list(),status(502));
  const oversized=new Response(' '.repeat(6*1024*1024+1));
  await assert.rejects(hs(scripted(oversized)).read('123'),status(502));
});

test('Zoho advertises provider timestamp conditions honestly and exposes writable candidates before opt-in',async()=>{
  const result=await zoho(scripted(auth,zMeta)).inspect();
  assert.equal(result.autoWriteSupported,true);assert.equal(result.conditionalUpdates,true);
  assert.equal(result.strongVersionMatch,false);assert.equal(result.updateCondition,'provider_timestamp');
  assert.equal(result.fields.find(field=>field.key==='Phone').updateable,true);
  assert.equal(result.fields.find(field=>field.key==='Phone').writable,false);
  assert.equal(result.fields.find(field=>field.key==='Email').updateable,false);
});

test('Zoho rejects a same-version field change before dispatching a write',async()=>{
  const mock=scripted(auth,zMeta,{data:[zRow('different value',oldVersion)]});
  await assert.rejects(zoho(mock,{writableFields:['Phone']}).update('123',{changes:{Phone:'reviewed new value'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'}}),error=>error.status===409 && error.writeOutcome==='rejected');
  assert.equal(mock.calls.filter(call=>call.init.method==='PUT').length,0);
});

test('Zoho requires the complete reviewed field snapshot and compares values independently of key order',async()=>{
  const invalid=scripted(auth,zMeta);
  await assert.rejects(zoho(invalid,{writableFields:['Phone']}).update('123',{changes:{Phone:'new'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991'}}),error=>error.status===400&&error.writeOutcome==='rejected');
  assert.equal(invalid.calls.length,2);
  const valid=scripted(auth,zMeta,{data:[zRow()]},{data:[{status:'success',code:'SUCCESS',details:{id:'123'}}]},{data:[zRow('new',newVersion)]});
  const record=await zoho(valid,{writableFields:['Phone']}).update('123',{changes:{Phone:'new'},expectedVersion:oldVersion,expectedFields:{Email:'demo@example.test',Phone:'020 7946 0991'}});
  assert.equal(record.fields.Phone,'new');
});

test('Zoho classifies definitive provider rejection separately from uncertain mutation outcomes',async()=>{
  const cases=[
    {response:new Response('',{status:412}),outcome:'rejected'},
    {response:new Response('',{status:403}),outcome:'rejected'},
    {response:{data:[{status:'error',code:'INVALID_DATA'}]},outcome:'rejected'},
    {response:{data:[{status:'error',code:'ALREADY_MODIFIED'}]},outcome:'rejected'},
    {response:new Response('',{status:500}),outcome:'unknown'},
    {response:new Response('',{status:408}),outcome:'unknown'},
    {response:new Response('not-json',{status:200}),outcome:'unknown'},
    {response:new Error('private-secret socket reset'),outcome:'unknown'},
    {response:{data:[{status:'success',code:'SUCCESS',details:{id:'wrong-contact'}}]},outcome:'unknown'},
    {response:{data:[{status:'error',code:'UNRECOGNISED_RESULT',message:'private-secret'}]},outcome:'unknown'},
  ];
  for(const {response,outcome} of cases) {
    const mock=scripted(auth,zMeta,{data:[zRow()]},response);
    await assert.rejects(zoho(mock,{writableFields:['Phone']}).update('123',{changes:{Phone:'new'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'}}),error=>error.writeOutcome===outcome&&!error.message.includes('private-secret'));
    assert.equal(mock.calls.filter(call=>call.init.method==='PUT').length,1,'mutation is never automatically retried');
  }
});

test('Zoho successful write followed by failed or mismatched readback is unknown, including status409',async()=>{
  for(const readback of [new Response('',{status:404}),new Error('read failed'),{data:[zRow('different',newVersion)]}]) {
    const mock=scripted(auth,zMeta,{data:[zRow()]},{data:[{status:'success',code:'SUCCESS',details:{id:'123'}}]},readback);
    await assert.rejects(zoho(mock,{writableFields:['Phone']}).update('123',{changes:{Phone:'new'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'}}),error=>error.writeOutcome==='unknown');
    assert.equal(mock.calls.filter(call=>call.init.method==='PUT').length,1);
  }
});

test('Zoho preflight authentication errors are rejected without a mutation attempt',async()=>{
  const mock=scripted(new Response('',{status:401}));
  await assert.rejects(zoho(mock,{writableFields:['Phone']}).update('123',{changes:{Phone:'new'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'}}),error=>error.writeOutcome==='rejected');
  assert.equal(mock.calls.filter(call=>call.init.method==='PUT').length,0);
});

test('Zoho checks the final server permission guard after preflight and before any mutation',async()=>{
  const mock=scripted(auth,zMeta,{data:[zRow()]});let guards=0;
  await assert.rejects(zoho(mock,{writableFields:['Phone']}).update('123',{changes:{Phone:'new'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'},beforeWrite(){guards++;assert.equal(mock.calls.length,3);return false;}}),error=>error.status===403&&error.writeOutcome==='rejected');
  assert.equal(guards,1);assert.equal(mock.calls.filter(call=>call.init.method==='PUT').length,0);
});

test('Zoho final permission guard runs after an OAuth refresh needed for the write',async()=>{
  const shortAuth={...auth,expires_in:1},mock=scripted(shortAuth,zMeta,shortAuth,{data:[zRow()]},shortAuth);let guards=0;
  await assert.rejects(zoho(mock,{writableFields:['Phone']}).update('123',{changes:{Phone:'new'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'},beforeWrite(){guards++;assert.equal(mock.calls.length,5);assert.ok(mock.calls.at(-1).url.pathname.endsWith('/oauth/v2/token'));return false;}}),error=>error.status===403&&error.writeOutcome==='rejected');
  assert.equal(guards,1);assert.equal(mock.calls.filter(call=>call.init.method==='PUT').length,0);
});

test('Zoho refuses asynchronous final guards rather than dispatching before they finish',async()=>{
  const mock=scripted(auth,zMeta,{data:[zRow()]});
  await assert.rejects(zoho(mock,{writableFields:['Phone']}).update('123',{changes:{Phone:'new'},expectedVersion:oldVersion,expectedFields:{Phone:'020 7946 0991',Email:'demo@example.test'},beforeWrite:async()=>true}),error=>error.status===400&&error.writeOutcome==='rejected');
  assert.equal(mock.calls.filter(call=>call.init.method==='PUT').length,0);
});
