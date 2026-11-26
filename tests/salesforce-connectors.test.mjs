import test from 'node:test';
import assert from 'node:assert/strict';
import {createSalesforceConnector} from '../src/connectors/salesforce.mjs';
import {Connections} from '../src/connections.mjs';
import {Store} from '../src/store.mjs';
import {CustomerRecords} from '../src/customers.mjs';

const base='https://example.my.salesforce.com',first='003000000000001AAA',second='003000000000002AAA';
const credentials={clientId:'fixture-client-id',clientSecret:'fixture-client-secret',refreshToken:'fixture-refresh-token'};
const config={instanceUrl:base,fields:['FirstName','MobilePhone']};
const contact=(Id=first)=>({Id,SystemModstamp:'2026-11-25T12:00:00.000+0000',FirstName:'Demo',MobilePhone:'+447700900001'});
const response=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
function fixture(overrides={}){
 const requests=[],state={};
 const fetchImpl=async(url,init)=>{
  requests.push({url,init});
  if(state.handle)return state.handle(url,init);
  if(url.endsWith('/services/oauth2/token'))return response({access_token:'fixture-access-token',token_type:'Bearer',instance_url:base,...state.oauth});
  if(url.endsWith('/describe'))return response({name:'Contact',queryable:true,fields:config.fields.map(name=>({name,label:name,type:'string'})),...state.metadata});
  if(url.includes('/query'))return response(state.query||{totalSize:1,done:true,records:[contact()]});
  return response(state.contact||contact());
 };
 const connector=createSalesforceConnector({credentials,config,fetchImpl,...overrides});
 return {connector,requests,state,fetchImpl};
}

test('Salesforce inspect, keyset list and exact Contact read project only selected fields',async()=>{
 const f=fixture();const metadata=await f.connector.inspect();assert.equal(metadata.provider,'salesforce');assert.equal(metadata.conditionalUpdates,false);assert.equal(metadata.autoWriteSupported,false);assert.equal(metadata.strongVersionMatch,false);assert.ok(metadata.fields.every(field=>field.writable===false));
 const read=await f.connector.read(first);assert.deepEqual(read,{id:first,fields:{FirstName:'Demo',MobilePhone:'+447700900001'},version:'2026-11-25T12:00:00.000+0000'});
 f.state.query={totalSize:2,done:true,records:[contact(),contact(second)]};
 const page=await f.connector.list({limit:1});assert.equal(page.records.length,1);assert.equal(page.nextCursor,first);
 f.state.query={totalSize:1,done:true,records:[contact(second)]};assert.equal((await f.connector.list({cursor:first,limit:1})).nextCursor,null);
 assert.equal(f.requests.filter(request=>request.url.endsWith('/token')).length,1,'short-lived access token is reused');
 const query=new URL(f.requests.at(-1).url).searchParams.get('q');assert.match(query,/FROM Contact WHERE Id > '003000000000001AAA' ORDER BY Id ASC LIMIT 2$/);
 assert.ok(f.requests.every(request=>request.init.redirect==='error'));
 assert.ok(f.requests.every(request=>request.url.startsWith(base+'/')));
 assert.ok(!f.requests.some(request=>request.url.includes(credentials.clientSecret)));
});

test('Salesforce refuses arbitrary origins, environment mismatch, injection fields and non-Contact IDs before requests',async()=>{
 for(const instanceUrl of ['http://example.my.salesforce.com','https://localhost','https://127.0.0.1','https://example.my.salesforce.com.evil.test','https://example.my.salesforce.com/path','https://secret@example.my.salesforce.com','https://example.my.salesforce.com:8443','https://example.sandbox.my.salesforce.com'])assert.throws(()=>createSalesforceConnector({credentials,config:{...config,instanceUrl}}));
 assert.throws(()=>createSalesforceConnector({credentials,config:{...config,fields:['Name FROM Account']}}));
 assert.throws(()=>createSalesforceConnector({credentials,config:{...config,writableFields:['FirstName']}}),e=>e.status===403);
 const f=fixture();await assert.rejects(f.connector.read('001000000000001AAA'),e=>e.status===400);await assert.rejects(f.connector.list({cursor:"123' OR Name != ''"}),e=>e.status===400);assert.equal(f.requests.length,0);
});

test('Salesforce query continuations must be bounded relative locators on the fixed API version',async()=>{
 const f=fixture();f.state.query={totalSize:2,done:false,records:[contact()],nextRecordsUrl:'/services/data/v64.0/query/locator-1'};
 const original=f.fetchImpl;
 const connector=createSalesforceConnector({credentials,config,fetchImpl:(url,init)=>url.endsWith('/locator-1') ? Promise.resolve(response({totalSize:2,done:true,records:[contact(second)]})) : original(url,init)});
 assert.equal((await connector.list({limit:2})).records.length,2);
 f.state.query.nextRecordsUrl='https://attacker.example/collect-token';await assert.rejects(f.connector.list({limit:2}),e=>e.status===502);
 assert.ok(!f.requests.some(request=>request.url.includes('attacker')));
 f.state.query={totalSize:2,done:true,records:[contact(),contact()]};await assert.rejects(f.connector.list({limit:2}),e=>e.status===502);
});

test('returned OAuth instance cannot redirect credentials and provider errors do not echo secrets',async()=>{
 const f=fixture();f.state.oauth={instance_url:'https://other.my.salesforce.com'};await assert.rejects(f.connector.inspect(),e=>e.status===503);assert.equal(f.requests.length,1);
 const g=fixture();g.state.handle=()=>response({error:'denied',message:credentials.clientSecret},401);
 await assert.rejects(g.connector.inspect(),error=>error.status===503 && !error.message.includes(credentials.clientSecret));
 const h=fixture();h.state.handle=()=>{throw new Error(credentials.refreshToken);};await assert.rejects(h.connector.inspect(),error=>error.status===502 && !error.message.includes(credentials.refreshToken));
});

test('Salesforce mapping and reads reject encrypted, missing, mismatched or structured fields',async()=>{
 const f=fixture();f.state.metadata={fields:[{name:'FirstName',type:'string',encrypted:true},{name:'MobilePhone',type:'phone'}]};await assert.rejects(f.connector.inspect(),e=>e.status===400);
 f.state.contact={...contact(),FirstName:{unsafe:'nested'}};await assert.rejects(f.connector.read(first),e=>e.status===400);
 f.state.contact=contact(second);await assert.rejects(f.connector.read(first),e=>e.status===502);
 f.state.contact={...contact(),FirstName:'x'.repeat(1001)};await assert.rejects(f.connector.read(first),e=>e.status===400);
 f.state.contact={Id:first,SystemModstamp:'2026-11-25T12:00:00Z',MobilePhone:'+447700900001'};await assert.rejects(f.connector.read(first),e=>e.status===409);
});

test('rotated refresh tokens persist before use and persistence failure prevents customer API access',async()=>{
 const rotated=[],f=fixture({onRefreshToken:async token=>rotated.push(token)});f.state.oauth={refresh_token:'new-refresh-secret'};
 await Promise.all([f.connector.inspect(),f.connector.read(first)]);assert.deepEqual(rotated,['new-refresh-secret']);assert.equal(f.requests.filter(request=>request.url.endsWith('/token')).length,1);
 const g=fixture({onRefreshToken:async()=>{throw new Error('storage unavailable');}});g.state.oauth={refresh_token:'new-refresh-secret'};
 await assert.rejects(g.connector.inspect(),e=>e.status===503 && /saved securely/.test(e.message));assert.equal(g.requests.length,1);
 const h=fixture();h.state.oauth={refresh_token:'new-refresh-secret'};await assert.rejects(h.connector.inspect(),e=>e.status===503);assert.equal(h.requests.length,1);
});

test('Salesforce Contact writes are explicitly unavailable and perform no network operation',async()=>{
 const f=fixture();await assert.rejects(f.connector.update(first,{changes:{FirstName:'Changed'},expectedVersion:'2026-11-25T12:00:00Z'}),e=>e.status===403&&e.writeOutcome==='rejected');assert.equal(f.requests.length,0);
});

test('connection storage persists rotated tokens encrypted without changing source identity or exposing callbacks',async t=>{
 const store=new Store(':memory:',{seed:false});t.after(()=>store.close());
 const customers=new CustomerRecords({store,sender:{configured:false}}),mock=fixture();let rotation=0;
 const fetchImpl=async(url,init)=>url.endsWith('/token') ? response({access_token:'new-access-'+(++rotation),refresh_token:'rotated-secret-'+rotation,token_type:'Bearer',instance_url:base}) : mock.fetchImpl(url,init);
 const connections=new Connections({store,customers,encryptionKey:'71'.repeat(32),adapters:{salesforce:args=>createSalesforceConnector({...args,fetchImpl})}});
 const line=store.create({customerRecordsEnabled:true,customerReferenceColumn:'Source record ID',customerPhoneColumn:'MobilePhone',customerFields:[{key:'name',source:'FirstName',label:'Name',readable:true,writable:false}]});
 const result=await connections.connect(line.id,{revision:1,kind:'salesforce',label:'Salesforce demo',credentials,config});
 const saved=connections.row(line.id);assert.equal(connections.open(saved).credentials.refreshToken,'rotated-secret-1');
 const preview=await connections.sync(line.id,{revision:result.line.revision});assert.equal(preview.count,1);
 const latest=connections.row(line.id);assert.equal(latest.id,saved.id);assert.equal(connections.open(latest).credentials.refreshToken,'rotated-secret-2');
 assert.doesNotMatch(JSON.stringify(latest),/rotated-secret|fixture-client-secret|onRefreshToken/);
 assert.doesNotMatch(JSON.stringify(result),/rotated-secret|fixture-client-secret|onRefreshToken/);
});
