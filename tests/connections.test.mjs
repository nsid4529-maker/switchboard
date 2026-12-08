import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {readFileSync} from 'node:fs';
import {Store} from '../src/store.mjs';
import {CustomerRecords} from '../src/customers.mjs';
import {Connections} from '../src/connections.mjs';
import {BookingService} from '../src/calendar.mjs';
import {AppError} from '../src/validation.mjs';
import {createApp} from '../server.mjs';

const key='31'.repeat(32),secret='fixture-private-token-do-not-return';
const fields=[{key:'name',source:'name',label:'Name',readable:true,writable:false},{key:'note',source:'note',label:'Case note',readable:true,writable:false},{key:'internal',source:'internal',label:'Private',readable:false,writable:false}];
function providerFixture(){
 const state={records:[{id:'123',fields:{name:'Demo customer',phone:'+447700900001',note:'Initial source note',internal:'never-speak-this'},version:'2026-11-25T12:00:00Z'}],reads:0,writes:0};
 const factory=({config={}}={})=>({inspect:async()=>{if(state.inspectError)throw state.inspectError;if(state.onInspect)await state.onInspect();return {autoWriteSupported:!!state.supportWrites,conditionalUpdates:!!state.supportWrites,fields:['name','phone','note','internal'].map(key=>({key,label:key,type:'text',updateable:!!state.supportWrites,writable:!!config.writableFields?.includes(key)}))};},list:async({cursor,limit})=>{const start=Number(cursor||0);return {records:structuredClone(state.records.slice(start,start+limit)),nextCursor:start+limit<state.records.length ? String(start+limit) : null};},read:async id=>{state.reads++;if(state.readError)throw state.readError;if(state.onRead)await state.onRead();const row=state.records.find(r=>r.id===id);if(!row)throw new AppError(404,'Contact missing.');return structuredClone(row);},update:async(id,args)=>{
  state.updateCalls=(state.updateCalls||0)+1;
  try{if(state.onPreflight)await state.onPreflight();if(state.rejectError)throw state.rejectError;args.beforeWrite?.();}catch(error){error.writeOutcome='rejected';throw error;}
  const row=state.records.find(record=>record.id===id);assert.equal(row.version,args.expectedVersion);assert.deepEqual(row.fields,args.expectedFields);
  state.writes++;Object.assign(row.fields,args.changes);row.version=`2026-11-25T12:01:${String(state.writes).padStart(2,'0')}Z`;
  if(state.afterMutation)await state.afterMutation();
  if(state.unknown){const error=new AppError(409,'Uncertain readback');error.writeOutcome='unknown';throw error;}
  return structuredClone(row);
 }});
 return {state,adapters:{hubspot:factory,zoho:factory,google_sheets:factory}};
}
function fixture(t){
 const store=new Store(':memory:',{seed:false});t.after(()=>store.close());new BookingService({db:store.db,calendar:{}});
 const messages=[],customers=new CustomerRecords({store,baseUrl:'https://switchboard.example',sender:{configured:true,send:async(to,body)=>{messages.push({to,body});return {status:'accepted'};}}});
 const {state,adapters}=providerFixture(),connections=new Connections({store,customers,encryptionKey:key,adapters});
 const line=store.create({customerRecordsEnabled:true,customerReferenceColumn:'Source record ID',customerPhoneColumn:'phone',customerFields:fields});
 const input=()=>({revision:store.line(line.id).revision,kind:'hubspot',label:'Example CRM',credentials:{accessToken:secret},config:{fields:['name','phone','note','internal']}});
 const sync=async()=>{const revision=store.line(line.id).revision,preview=await connections.sync(line.id,{revision});return connections.sync(line.id,{revision,confirmed:true,digest:preview.digest});};
 const setup=async()=>{await connections.connect(line.id,input());await sync();const current=store.line(line.id);store.setPrepared(line.id,{agentId:'source-agent',revision:current.revision,version:0,customerConnectionId:connections.preparation(current)});};
 const call=(id='source-call')=>({call_id:id,agent_id:'source-agent',call_type:'phone_call',direction:'inbound',call_status:'ongoing',from_number:'+447700900001'});
 const verify=async(c=call())=>{await connections.requestAccess(c,{mode:'existing',customerReference:'123',confirmed:true});const token=messages.at(-1).body.match(/\/verify#([a-f0-9]{64})/)[1];await connections.approval(token,true);return c;};
 return {store,customers,connections,state,adapters,messages,line,input,sync,setup,call,verify};
}

test('source credentials are encrypted, schema readbacks contain no secrets, and key is required',async t=>{
 const f=fixture(t),withoutKey=new Connections({store:f.store,customers:f.customers,adapters:f.adapters});
 await assert.rejects(withoutKey.connect(f.line.id,f.input()),e=>e.status===503);
 const result=await f.connections.connect(f.line.id,f.input());
 assert.equal(result.line.revision,2);assert.equal(result.connected,true);assert.equal(result.readOnly,true);
 assert.ok(result.columns.includes('Source record ID'));assert.equal(result.line.customerConnectionId,f.connections.row(f.line.id).id);
 assert.doesNotMatch(JSON.stringify(result),/fixture-private-token/);
 assert.doesNotMatch(JSON.stringify(f.store.db.prepare('SELECT * FROM source_connections').all()),/fixture-private-token/);
 assert.equal(f.connections.open(f.connections.row(f.line.id)).credentials.accessToken,secret);
 const wrongKey=new Connections({store:f.store,customers:f.customers,encryptionKey:'41'.repeat(32),adapters:f.adapters});
 assert.throws(()=>wrongKey.open(f.connections.row(f.line.id)),e=>e.status===503);
 const other=f.store.create(),row=f.connections.row(f.line.id);assert.throws(()=>f.connections.open({...row,line_id:other.id}),e=>e.status===503);
});

test('failed inspection stores nothing; existing data, deployed agents and write opt-ins cannot be repointed',async t=>{
 const f=fixture(t);f.state.inspectError=new AppError(503,'Denied');
 await assert.rejects(f.connections.connect(f.line.id,f.input()),e=>e.status===503);assert.equal(f.connections.row(f.line.id),null);assert.equal(f.store.line(f.line.id).revision,1);
 delete f.state.inspectError;
 await assert.rejects(f.connections.connect(f.line.id,{...f.input(),config:{fields:['name'],allowNonAtomicUpdates:true}}),e=>e.status===400);
 f.store.setPrepared(f.line.id,{agentId:'old-agent',revision:1,version:0});
 await assert.rejects(f.connections.connect(f.line.id,f.input()),e=>e.status===409);
});

test('source previews are exact, new-only and atomically link provider records; source changes invalidate review',async t=>{
 const f=fixture(t);await f.connections.connect(f.line.id,f.input());const revision=f.store.line(f.line.id).revision;
 const preview=await f.connections.sync(f.line.id,{revision});assert.equal(preview.count,1);assert.equal(f.customers.count(f.line.id),0);
 f.state.records[0].version='2026-11-25T12:01:00Z';
 await assert.rejects(f.connections.sync(f.line.id,{revision,confirmed:true,digest:preview.digest}),e=>e.status===409);
 assert.equal(f.customers.count(f.line.id),0);await f.sync();assert.equal(f.customers.count(f.line.id),1);assert.equal(f.connections.status(f.line.id).recordCount,1);
 assert.equal(f.customers.record(f.line.id,'123').value.source,'Example CRM');
 await assert.rejects(f.sync(),e=>e.status===409);
 assert.throws(()=>f.connections.validateConfig(f.store.line(f.line.id),{customerFields:fields.map(field=>({...field,writable:true}))}),e=>e.status===400);
 assert.throws(()=>f.connections.validateConfig(f.store.line(f.line.id),{customerConnectionId:'forged'}),e=>e.status===403);
});

test('ambiguous or invalid mobiles and oversized sources never partially import',async t=>{
 const f=fixture(t);await f.connections.connect(f.line.id,f.input());
 f.state.records.push({...structuredClone(f.state.records[0]),id:'456'});
 await assert.rejects(f.sync(),/duplicate reference or verification mobile/);assert.equal(f.customers.count(f.line.id),0);
 f.state.records[1].fields.phone='not-a-mobile';await assert.rejects(f.sync(),/supported UK\/US mobile/);
 f.state.records=Array.from({length:501},(_,i)=>({...structuredClone(f.state.records[0]),id:String(i)}));
 await assert.rejects(f.sync(),/at most 500/);assert.equal(f.customers.count(f.line.id),0);assert.equal(f.connections.status(f.line.id).recordCount,0);
});

test('source import and source-ID bindings roll back together on storage failure',async t=>{
 const f=fixture(t);await f.connections.connect(f.line.id,f.input());
 const original=f.customers.import.bind(f.customers);
 f.customers.import=(line,input,options)=>original(line,input,input.confirmed ? {onImport:()=>{options.onImport();throw new Error('Fixture write failed');}} : options);
 await assert.rejects(f.sync(),/Fixture write failed/);
 assert.equal(f.customers.count(f.line.id),0);assert.equal(f.connections.status(f.line.id).recordCount,0);assert.equal(f.connections.status(f.line.id).lastSyncAt,null);
});

test('verified calls use fresh authoritative values, keep hidden fields private and never write externally',async t=>{
 const f=fixture(t);await f.setup();assert.equal((await f.connections.read(f.call())).status,'not_requested');
 const call=await f.verify();assert.equal(f.messages.length,1);assert.equal(f.state.reads,2);
 f.state.records[0].fields.note='Changed after import';
 const result=await f.connections.read(call);assert.equal(result.fields.note,'Changed after import');assert.equal(result.fields.internal,undefined);
 assert.equal(result.source.fresh,true);assert.equal(result.source.readOnly,true);assert.equal(result.source.label,'Example CRM');assert.deepEqual(result.writableFields,[]);
 assert.doesNotMatch(JSON.stringify(result),/never-speak-this|fixture-private-token/);
 await assert.rejects(f.connections.save(call,{confirmed:true,version:result.version,changes:{note:'write'}}),e=>e.status===403);assert.equal(f.state.writes,0);
 assert.equal(f.customers.record(f.line.id,'123').value.fields.note,'Initial source note','read-through does not silently overwrite the imported snapshot');
});

async function enableWrites(f){
 f.state.supportWrites=true;await f.connections.configureWrites(f.line.id,{revision:f.store.line(f.line.id).revision,enabled:true,allowedFields:['note']});
 const line=f.store.update(f.line.id,{revision:f.store.line(f.line.id).revision,customerFields:fields.map(field=>({...field,writable:field.key==='note'}))});
 f.store.setPrepared(f.line.id,{agentId:'write-agent',revision:line.revision,version:0,customerConnectionId:f.connections.preparation(line),customerConnectionWriteRevision:line.customerConnectionWriteRevision});
 return f.verify({...f.call(),agent_id:'write-agent'});
}
const writeArgs=(read,text='Agreed callback preference')=>({confirmed:true,version:read.version,writeVersion:read.writeVersion,changes:{note:text}});

test('approved conditional writes require fresh bound tokens and preserve old read-only snapshots',async t=>{
 const f=fixture(t);await f.setup();const call=await enableWrites(f),read=await f.connections.read(call);
 assert.deepEqual(read.writableFields,['note']);assert.match(read.writeVersion,/^[a-f0-9]{64}$/);
 const old=await f.verify({...f.call('old-readonly')});assert.deepEqual((await f.connections.read(old)).writableFields,[]);
 await assert.rejects(f.connections.save(old,writeArgs(read)),e=>e.status===403);
 await assert.rejects(f.connections.save(call,{...writeArgs(read),confirmed:false}),e=>e.status===400);
 await assert.rejects(f.connections.save(call,{...writeArgs(read),changes:{internal:'leak'}}),e=>e.status===400);
 const result=await f.connections.save(call,writeArgs(read));assert.equal(result.status,'updated');assert.equal(f.state.writes,1);
 assert.deepEqual(await f.connections.save(call,writeArgs(read)),result);assert.equal(f.state.writes,1);
 assert.equal(f.customers.record(f.line.id,'123').value.fields.note,'Agreed callback preference');assert.equal(f.customers.record(f.line.id,'123').value.fields.internal,'never-speak-this');
 assert.doesNotMatch(JSON.stringify(f.store.db.prepare('SELECT * FROM source_read_receipts').all()),new RegExp(read.writeVersion));
 const audit=f.customers.overview(f.line.id,'123').customer.changes;assert.ok(audit.some(change=>change.kind==='source_update'&&change.status==='updated'));
 assert.ok(!JSON.stringify(audit.filter(change=>change.kind==='source_update')).includes('Agreed callback preference'));
});

test('same-timestamp source changes reject the old token, then fresh agreement can succeed on the same call',async t=>{
 const f=fixture(t);await f.setup();const call=await enableWrites(f),read=await f.connections.read(call),args=writeArgs(read);
 f.state.records[0].fields.note='Changed by a teammate without a timestamp change';
 await assert.rejects(f.connections.save(call,args),e=>e.status===409);assert.equal(f.state.writes,0);
 await assert.rejects(f.connections.save(call,args),e=>e.status===409);assert.equal(f.state.writes,0);
 const next=await f.connections.read(call);assert.notEqual(next.writeVersion,read.writeVersion);
 assert.equal((await f.connections.save(call,writeArgs(next))).status,'updated');assert.equal(f.state.writes,1);
});

test('uncertain provider outcomes persist, never replay a mutation and quarantine writes across calls',async t=>{
 const f=fixture(t);await f.setup();const call=await enableWrites(f),read=await f.connections.read(call),args=writeArgs(read);f.state.unknown=true;
 const result=await f.connections.save(call,args);assert.equal(result.status,'needs_review');assert.equal(f.state.writes,1);
 assert.equal(f.customers.record(f.line.id,'123').value.fields.note,'Initial source note');
 assert.deepEqual(await f.connections.save(call,args),result);assert.equal(f.state.writes,1);
 const restarted=new Connections({store:f.store,customers:f.customers,encryptionKey:key,adapters:f.adapters});assert.deepEqual(await restarted.save(call,args),result);assert.equal(f.state.writes,1);
 const other=await f.verify({...f.call('second-call'),agent_id:'write-agent'}),fresh=await restarted.read(other);assert.equal(fresh.fields.note,'Agreed callback preference');
 await assert.rejects(restarted.save(other,writeArgs(fresh,'Another preference')),e=>e.status===409);assert.equal(f.state.writes,1);
 assert.ok(f.customers.overview(f.line.id,'123').customer.changes.some(change=>change.status==='needs_review'&&change.needsReview));
});

test('expiry or policy revocation during provider preflight prevents mutation; revocation after dispatch is uncertain',async t=>{
 const f=fixture(t);await f.setup();const call=await enableWrites(f),read=await f.connections.read(call);
 f.state.onPreflight=async()=>f.connections.configureWrites(f.line.id,{revision:f.store.line(f.line.id).revision,enabled:false,allowedFields:[]});
 await assert.rejects(f.connections.save(call,writeArgs(read)),e=>e.status===403);assert.equal(f.state.writes,0);
 const g=fixture(t);await g.setup();const second=await enableWrites(g),read2=await g.connections.read(second);
 g.state.afterMutation=async()=>g.connections.disconnect(g.line.id,{revision:g.store.line(g.line.id).revision});
 assert.equal((await g.connections.save(second,writeArgs(read2))).status,'needs_review');assert.equal(g.state.writes,1);assert.equal(g.customers.record(g.line.id,'123').version,1);
});

test('source write policy excludes identity, private, financial and decision fields',async t=>{
 const f=fixture(t);await f.setup();f.state.supportWrites=true;
 for(const allowedFields of [['name'],['phone'],['internal'],['Source record ID']])await assert.rejects(f.connections.configureWrites(f.line.id,{revision:f.store.line(f.line.id).revision,enabled:true,allowedFields}),e=>e.status===403);
 const metadata={fields:['Approval_Status','Eligibility','Entitlement','Approved','Owner','Permission','Balance','Description'].map(key=>({key,label:key,type:'text',updateable:true}))};
 assert.deepEqual(f.connections.candidates(f.store.line(f.line.id),metadata).map(field=>field.key),['Description']);
 await f.connections.configureWrites(f.line.id,{revision:f.store.line(f.line.id).revision,enabled:true,allowedFields:['note']});assert.deepEqual(f.connections.status(f.line.id).writableCandidates.map(field=>field.key),['note']);
 const empty=f.store.create();await assert.rejects(f.connections.configureWrites(empty.id,{revision:1,enabled:true,allowedFields:['Description']}),e=>e.status===404);
});

test('read tokens cannot cross calls or survive expiry during final provider preflight',async t=>{
 const f=fixture(t);await f.setup();const first=await enableWrites(f),read=await f.connections.read(first);
 const second=await f.verify({...f.call('other-verified'),agent_id:'write-agent'});
 await assert.rejects(f.connections.save(second,writeArgs(read)),e=>e.status===409);assert.equal(f.state.writes,0);
 f.state.onPreflight=async()=>f.store.db.prepare('UPDATE customer_access SET expires=? WHERE call_id=?').run(Date.now()-1,first.call_id);
 await assert.rejects(f.connections.save(first,writeArgs(read)),e=>e.status===403);assert.equal(f.state.writes,0);
});

test('a durable record lock prevents two concurrent verified calls from mutating the same source customer',async t=>{
 const f=fixture(t);await f.setup();const first=await enableWrites(f),read1=await f.connections.read(first);
 const second=await f.verify({...f.call('concurrent-call'),agent_id:'write-agent'}),read2=await f.connections.read(second);
 let started,release;const ready=new Promise(resolve=>{started=resolve;});
 f.state.onPreflight=async()=>{started();await new Promise(resolve=>{release=resolve;});};
 const saving=f.connections.save(first,writeArgs(read1));await ready;
 await assert.rejects(f.connections.save(second,writeArgs(read2,'Second caller change')),e=>e.status===409);
 release();assert.equal((await saving).status,'updated');assert.equal(f.state.writes,1);assert.equal(f.state.updateCalls,1);
});

test('a failure to commit the confirmed local mirror records uncertainty without retrying the external write',async t=>{
 const f=fixture(t);await f.setup();const call=await enableWrites(f),read=await f.connections.read(call),original=f.customers.audit.bind(f.customers);
 f.customers.audit=(line,reference,callId,value)=>{if(value.kind==='source_update'&&value.status==='updated')throw Error('Fixture storage failure');return original(line,reference,callId,value);};
 const args=writeArgs(read);assert.equal((await f.connections.save(call,args)).status,'needs_review');assert.equal(f.state.writes,1);
 assert.equal(f.customers.record(f.line.id,'123').version,1);assert.equal((await f.connections.save(call,args)).status,'needs_review');assert.equal(f.state.writes,1);
});

test('provider failure, changed contact and disconnect fail closed at verification and read time',async t=>{
 const f=fixture(t);await f.setup();f.state.records[0].fields.phone='+447700900002';
 await assert.rejects(f.connections.requestAccess(f.call(),{mode:'existing',customerReference:'123',confirmed:true}),e=>e.status===403);assert.equal(f.messages.length,0);
 f.state.records[0].fields.phone='+447700900001';const call=await f.verify();
 f.state.readError=new AppError(503,'Source offline');await assert.rejects(f.connections.read(call),e=>e.status===503);delete f.state.readError;
 f.state.records[0].fields.phone='+447700900002';await assert.rejects(f.connections.read(call),e=>e.status===403);
 f.connections.disconnect(f.line.id,{revision:f.store.line(f.line.id).revision});
 await assert.rejects(f.connections.read(call),e=>e.status===503);assert.equal(f.connections.status(f.line.id).connected,false);
});

test('source identity is pinned to prepared agents and cannot be substituted by a tool argument',async t=>{
 const f=fixture(t);await f.setup();const profile=f.store.profileSnapshot('source-agent');assert.equal(profile.customerConnectionId,f.connections.row(f.line.id).id);
 const other=f.store.create({customerRecordsEnabled:true,customerReferenceColumn:'Source record ID',customerPhoneColumn:'phone',customerFields:fields});
 f.store.setPrepared(other.id,{agentId:'other-agent',revision:other.revision,version:0});
 assert.equal((await f.connections.read({...f.call(),agent_id:'other-agent'})).status,'not_requested');
 const call=await f.verify();await assert.rejects(f.connections.read({...call,agent_id:'other-agent'}),e=>e.status===403);
 const current=f.store.line(f.line.id);f.store.setPrepared(f.line.id,{agentId:'unbound-agent',revision:current.revision,version:0});
 await assert.rejects(f.connections.read({...f.call(),call_id:'unbound',agent_id:'unbound-agent'}),e=>e.status===403);
 assert.equal(f.store.profileSnapshot('source-agent').customerConnectionId,profile.customerConnectionId);
});

test('a source disconnected during an awaited read cannot return private cached results',async t=>{
 const f=fixture(t);await f.setup();const call=await f.verify();
 f.state.onRead=async()=>f.connections.disconnect(f.line.id,{revision:f.store.line(f.line.id).revision});
 await assert.rejects(f.connections.read(call),e=>e.status===503);
});

test('reconnect preserves source identity and encrypted credentials but never revives old approval grants',async t=>{
 const f=fixture(t);await f.setup();const call=await f.verify(),original=f.connections.row(f.line.id);
 f.connections.disconnect(f.line.id,{revision:f.store.line(f.line.id).revision});
 assert.match(f.connections.status(f.line.id).message,/disconnected/);
 const revision=f.store.line(f.line.id).revision;
 await assert.rejects(f.connections.reconnect(f.line.id,{revision,credentials:{accessToken:'replacement'}}),e=>e.status===400);
 f.state.inspectError=new AppError(503,'Denied');await assert.rejects(f.connections.reconnect(f.line.id,{revision}),e=>e.status===503);assert.equal(f.connections.status(f.line.id).connected,false);delete f.state.inspectError;
 const result=await f.connections.reconnect(f.line.id,{revision});assert.equal(result.connected,true);
 const restored=f.connections.row(f.line.id);assert.equal(restored.id,original.id);assert.equal(restored.secret,original.secret);
 assert.equal((await f.connections.read(call)).status,'pending');
 const next=await f.verify(f.call('new-approved-call'));assert.equal((await f.connections.read(next)).status,'verified');
});

test('reconnect never recreates a source removed during its schema check',async t=>{
 const f=fixture(t);await f.connections.connect(f.line.id,f.input());f.connections.disconnect(f.line.id,{revision:f.store.line(f.line.id).revision});
 f.state.onInspect=async()=>f.store.db.prepare('DELETE FROM source_connections WHERE line_id=?').run(f.line.id);
 await assert.rejects(f.connections.reconnect(f.line.id,{revision:f.store.line(f.line.id).revision}),e=>e.status===409);
 assert.equal(f.connections.row(f.line.id),null);
});

test('connection routes enforce login, ownership, immutable identity and source-only import boundaries',async t=>{
 const store=new Store(':memory:',{seed:false}),mock=providerFixture(),app=createApp({store,connectorAdapters:mock.adapters,env:{HOST:'127.0.0.1',ADMIN_PASSWORD:'test-admin-password-long',CONNECTOR_ENCRYPTION_KEY:key}});
 t.after(()=>store.close());
 const a=app.accounts.create({companyName:'Company A',email:'a@example.test'}),b=app.accounts.create({companyName:'Company B',email:'b@example.test'}),token=await app.accounts.redeem(a.token,'company test passphrase long');
 const request=async(path,method='GET',data,cookie=token)=>{
  const req=Readable.from(data===undefined ? [] : [Buffer.from(JSON.stringify(data))]);
  Object.assign(req,{url:path,method,headers:{host:'127.0.0.1','content-type':'application/json',...(cookie ? {cookie:'switchboard_session='+cookie} : {})},socket:{remoteAddress:'127.0.0.1'}});
  const result={},res={setHeader(){},writeHead(status){result.status=status;},end(body){result.body=JSON.parse(body);}};
  await app.server.listeners('request')[0](req,res);return result;
 };
 const base=`/api/lines/${a.line.id}`,other=`/api/lines/${b.line.id}`;
 assert.equal((await request(base+'/connection','GET',undefined,'')).status,401);
 assert.equal((await request(other+'/connection')).status,404);
 const input={revision:1,kind:'hubspot',label:'Tenant CRM',credentials:{accessToken:secret},config:{fields:['name','phone','note','internal']}};
 assert.equal((await request(other+'/connection','POST',input)).status,404);
 const connected=await request(base+'/connection','POST',input);assert.equal(connected.status,200);assert.equal(connected.body.line.revision,2);
 assert.doesNotMatch(JSON.stringify(connected.body),/fixture-private-token/);
 assert.equal((await request(base,'PUT',{revision:2,customerConnectionId:'forged'})).status,403);
 assert.equal((await request(base,'PUT',{revision:2,customerCreateEnabled:true})).status,400);
 assert.equal((await request(base+'/customers/import','POST',{revision:2,format:'json',data:'[]'})).status,409);
 assert.equal((await request(base+'/customers/excel','POST',{inspect:true,data:'AAAA',sheetName:'Sheet1'})).status,409);
 assert.equal((await request(other+'/connection/disconnect','POST',{revision:1})).status,404);
 assert.equal((await request(base+'/connection/disconnect','POST',{revision:2})).status,200);
 const tokenB=await app.accounts.redeem(b.token,'second company test passphrase'),workbook=readFileSync(new URL('../examples/customers/spreadsheet-demo.xlsx',import.meta.url)).toString('base64');
 const excelInput={data:workbook,sheetName:'Customers'};
 const inspected=await request(other+'/customers/excel','POST',{...excelInput,inspect:true},tokenB);assert.equal(inspected.status,200);assert.equal(inspected.body.count,2);assert.ok(inspected.body.columns.includes('Customer reference'));
 const updated=await request(other,'PUT',{revision:1,customerRecordsEnabled:true,customerReferenceColumn:'Customer reference',customerPhoneColumn:'Verification mobile',customerFields:[{key:'name',source:'Name',label:'Name',readable:true,writable:false}]},tokenB);assert.equal(updated.status,200);
 const preview=await request(other+'/customers/excel','POST',{...excelInput,revision:2},tokenB);assert.equal(preview.status,200);assert.equal(preview.body.status,'preview');
 const imported=await request(other+'/customers/excel','POST',{...excelInput,revision:2,confirmed:true,digest:preview.body.digest},tokenB);assert.equal(imported.status,200);assert.equal(imported.body.count,2);
 assert.equal(app.customers.count(b.line.id),2);assert.equal(app.customers.count(a.line.id),0);
});
