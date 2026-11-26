import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {Store} from '../src/store.mjs';
import {CustomerRecords,parseCustomerImport} from '../src/customers.mjs';
import {Brain} from '../src/brain.mjs';
import {rowsFromDataset,chunksFromRows,toCsv} from '../examples/customers/hvac-onboarding/generate.mjs';
const base=new URL('../examples/customers/hvac-onboarding/',import.meta.url),source=JSON.parse(readFileSync(new URL('../examples/datasets/hvac.json',import.meta.url)));
const settings=JSON.parse(readFileSync(new URL('settings.json',base))),manifest=JSON.parse(readFileSync(new URL('manifest.json',base)));

test('HVAC onboarding preserves 500 customers and all related source facts without truncation',()=>{
 const rows=rowsFromDataset(source);assert.equal(rows.length,500);
 assert.equal(new Set(rows.map(row=>row['Verification mobile'])).size,500);
 for(const [index,row] of rows.entries()) {
  const customer=source.customers[index];assert.equal(row['Customer reference'],customer.id);assert.match(row['Verification mobile'],/^\+447700900\d{3}$/);
  assert.equal(row.Name,customer.name);assert.equal(row.Email,customer.email);
  for(const [column,key] of [['Account','account'],['Sites','sites'],['Equipment','assets'],['Jobs','jobs'],['Visits','visits'],['Invoices','invoices'],['Cases','cases'],['History','history']]) assert.deepEqual(JSON.parse(row[column]),customer[key],`${customer.id} ${key}`);
  assert.equal(JSON.parse(row.Jobs)[0].detail,customer.scenario.expected);
  assert.ok(Object.values(row).every(value=>value.length<=1000));
 }
 assert.deepEqual(manifest.relatedRecords,{sites:562,assets:500,jobs:500,visits:500,invoices:62,cases:500,history:1000});
 const malformed=structuredClone(source);malformed.customers[0].jobs[0].detail='x'.repeat(1001);assert.throws(()=>rowsFromDataset(malformed),/never truncate/);
});
test('every packaged CSV and JSON batch passes the actual importer and matches its manifest',()=>{
 const chunks=chunksFromRows(rowsFromDataset(source));assert.equal(chunks.length,7);
 for(const file of manifest.files) {
  const bytes=readFileSync(new URL(file.file,base));assert.equal(bytes.length,file.bytes);assert.ok(bytes.length<180000);assert.equal(createHash('sha256').update(bytes).digest('hex'),file.sha256);
  const parsed=parseCustomerImport(file.format,bytes.toString()),index=Number(file.file.match(/\d+/)[0])-1;
  assert.equal(parsed.length,file.records);assert.deepEqual(parsed,chunks[index]);
 }
 for(const chunk of chunks)assert.deepEqual(parseCustomerImport('csv',toCsv(chunk)),chunk);
});
test('full HVAC pack imports atomically in batches, isolates another line and keeps source fields read-only',t=>{
 const store=new Store(':memory:',{seed:false});t.after(()=>store.close());
 const service=new CustomerRecords({store,sender:{configured:false}}),line=store.create(settings),other=store.create({...settings,name:'Other company'});
 for(const file of manifest.files.filter(file=>file.format==='json')) {
  const input={format:'json',data:readFileSync(new URL(file.file,base),'utf8'),revision:line.revision};
  const preview=service.import(line.id,input);assert.equal(preview.count,file.records);
  service.import(line.id,{...input,confirmed:true,digest:preview.digest});
 }
 assert.equal(service.count(line.id),500);assert.equal(service.count(other.id),0);
 const fieldKeys=new Set(settings.customerFields.map(field=>field.key));assert.equal(fieldKeys.size,14);
 assert.deepEqual(settings.customerFields.filter(field=>field.writable).map(field=>field.key),['service_request','access_notes','contact_preference']);
 const invoice=JSON.parse(service.record(line.id,'HVAC-DEMO-0007').value.fields.invoices)[0];assert.equal(invoice.totalPence,18000);assert.equal(invoice.paymentStatus,'unpaid');
 assert.equal(JSON.parse(service.record(line.id,'HVAC-DEMO-0005').value.fields.sites).length,2);
 const duplicate={format:'json',data:readFileSync(new URL('customers-01.json',base),'utf8'),revision:line.revision};assert.throws(()=>service.import(line.id,duplicate),error=>error.status===409);assert.equal(service.count(line.id),500);
});
test('HVAC caller brain preserves all reviewed topics and fits approval limits without personal records',t=>{
 const pack=JSON.parse(readFileSync(new URL('brain.json',base)));assert.equal(pack.notes.length,21);assert.equal(new Set(pack.notes.map(note=>note.title)).size,21);
 assert.ok(pack.notes.reduce((sum,note)=>sum+note.content.length,0)<64000);
 const store=new Store(':memory:',{seed:false});t.after(()=>store.close());const brain=new Brain(store);let line=store.create(settings);
 for(const note of pack.notes) {assert.equal(note.status,'approved');assert.equal(note.audience,'caller');assert.ok(note.content.length<=6000);line=brain.save(line.id,null,{...note,lineRevision:line.revision}).line;}
 assert.equal(brain.snapshot(line.id).entries.length,21);
 const content=pack.notes.map(note=>note.content).join('\n');assert.doesNotMatch(content,/HVAC-DEMO-\d{4}|hvac\d+@example.invalid|\+447700900\d{3}/);
 assert.doesNotMatch(content,/No customer directory is connected|no populated CRM|No engineer calendar, qualification register, stock system or booking connector is connected/);
 assert.match(content,/private mobile-approval/);assert.match(content,/not.*site visit|not a site visit/);assert.match(content,/cannot cancel or reschedule/);
});
