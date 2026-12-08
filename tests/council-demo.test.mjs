import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Store} from '../src/store.mjs';
import {Brain} from '../src/brain.mjs';
import {BookingService} from '../src/calendar.mjs';
import {CustomerRecords,parseCustomerImport} from '../src/customers.mjs';
import {departments,makeResidents,csvFor,profile} from '../examples/council/generate.mjs';

const read=name=>readFileSync(new URL('../examples/council/'+name,import.meta.url),'utf8');
const json=name=>JSON.parse(read(name));

test('council pack has 600 deterministic, import-sized fictional records across all six services',()=>{
 const rows=makeResidents(),manifest=json('manifest.json');
 assert.equal(rows.length,600);assert.equal(new Set(rows.map(r=>r['Resident reference'])).size,600);
 assert.equal(new Set(rows.map(r=>r['Verification mobile'])).size,600);
 assert.equal(new Set(rows.map(r=>r['Case type'])).size,24);
 assert.equal(manifest.historyEvents,2400);assert.equal(manifest.synthetic,true);
 assert.deepEqual(json('profile.json'),profile);
 for(const [d,department] of departments.entries()){
  const expected=rows.slice(d*100,(d+1)*100),file=`residents-${department.key}.csv`,data=read(file);
  assert.equal(data,csvFor(expected));assert.ok(Buffer.byteLength(data)<=180000);
  assert.equal(manifest.files[d].bytes,Buffer.byteLength(data));
  assert.deepEqual(parseCustomerImport('csv',data),expected);
  for(const row of expected){
   assert.equal(row['Service section'],department.name);
   assert.match(row['Verification mobile'],/^\+447700900\d{3}$/);
   assert.equal((row['Case history'].match(/2026-11-/g)||[]).length,4);
   assert.ok(Object.values(row).every(v=>v.length<=1000));
  }
 }
 const cases=json('acceptance.json');assert.equal(cases.length,24);
 assert.equal(new Set(cases.map(c=>c.service)).size,6);
 assert.ok(cases.every(c=>rows.some(r=>r['Resident reference']===c.reference)));
});

test('all council files import through reviewed previews without overwrites or other-line leakage',t=>{
 const store=new Store(':memory:',{seed:false});t.after(()=>store.close());
 const service=new CustomerRecords({store,sender:{configured:false},baseUrl:'https://switchboard.example'});
 const line=store.create(profile),other=store.create({...profile,businessName:'Unrelated demo'});
 for(const department of departments){
  const input={revision:line.revision,format:'csv',data:read(`residents-${department.key}.csv`)};
  const preview=service.import(line.id,input);assert.equal(preview.count,100);
  service.import(line.id,{...input,confirmed:true,digest:preview.digest});
  assert.throws(()=>service.import(line.id,input),/already exists/);
 }
 assert.equal(service.count(line.id),600);assert.equal(service.count(other.id),0);
 assert.equal(service.record(other.id,'COUNCIL-DEMO-0001'),null);
 assert.equal(line.phoneNumber,'');assert.equal(line.smsEnabled,false);assert.equal(line.bookingEnabled,false);
});

test('reviewed council brain accepts every note, keeps team guidance private and has official provenance',t=>{
 const store=new Store(':memory:',{seed:false});t.after(()=>store.close());
 const line=store.create(profile),other=store.create(profile),brain=new Brain(store),notes=json('brain.json');
 assert.equal(notes.length,30);
 for(const note of notes)brain.save(line.id,null,{...note,lineRevision:store.line(line.id).revision});
 assert.equal(brain.snapshot(line.id).entries.length,28);assert.equal(brain.snapshot(other.id).entries.length,0);
 for(const note of notes.filter(n=>n.audience==='team'))assert.ok(!brain.snapshot(line.id).entries.some(n=>n.title===note.title));
 const sources=json('sources.json');assert.equal(sources.length,24);
 for(const source of sources){assert.equal(new URL(source.url).hostname,'www.newham.gov.uk');assert.equal(source.checkedAt,'2026-11-25');assert.ok(notes.some(n=>n.source.includes(source.url)));}
 assert.ok(notes.some(n=>/PCN/.test(n.title)&&/phone/.test(n.content)));
});

test('verified council access exposes only its single fictional service and saves agreed notes, never official statuses',async t=>{
 const store=new Store(':memory:',{seed:false});t.after(()=>store.close());
 new BookingService({db:store.db,calendar:{}});
 const messages=[],service=new CustomerRecords({store,baseUrl:'https://switchboard.example',sender:{configured:true,send:async(to,body)=>{messages.push({to,body});return {status:'accepted'};}}});
 const line=store.create(profile),input={revision:line.revision,format:'csv',data:read('residents-council_tax.csv')};
 const preview=service.import(line.id,input);service.import(line.id,{...input,confirmed:true,digest:preview.digest});
 store.setPrepared(line.id,{agentId:'council-fixture-agent',revision:line.revision,version:0});
 const call={call_id:'council-call',agent_id:'council-fixture-agent',call_type:'phone_call',direction:'inbound',call_status:'ongoing',from_number:'+447700900000'};
 assert.equal(service.read(call).status,'not_requested');
 await service.requestAccess(call,{mode:'existing',customerReference:'COUNCIL-DEMO-0001',confirmed:true});
 assert.equal(messages.length,1);service.approval(messages[0].body.match(/\/verify#([a-f0-9]{64})/)[1],true);
 const result=service.read(call);assert.equal(result.fields.service,'Council tax');assert.equal(result.fields.internal_routing,undefined);
 assert.doesNotMatch(JSON.stringify(result),/COUNCIL-TEAM-ONLY/);
 assert.deepEqual(result.writableFields,['contact_preference','callback_request','additional_information']);
 assert.throws(()=>service.save(call,{confirmed:true,version:result.version,changes:{case_status:'Approved'}}),/editable/);
 const saved=service.save(call,{confirmed:true,version:result.version,changes:{additional_information:'Unverified caller request: please explain the separate move-notification steps.'}});
 assert.equal(saved.status,'updated');assert.equal(service.read(call).fields.case_status,result.fields.case_status);
 assert.match(service.read(call).fields.additional_information,/Unverified caller request/);
 assert.deepEqual(service.read(call).appointments,[]);
});
