import {randomBytes,randomUUID,createCipheriv,createDecipheriv,createHash,createHmac} from 'node:crypto';
import {AppError} from './validation.mjs';
import {parseCustomerImport} from './customers.mjs';
import {supportedNumber} from './sms.mjs';
import {createHubSpotConnector,createZohoConnector} from './connectors/crm.mjs';
import {createSheetsConnector} from './connectors/spreadsheets.mjs';
import {createSalesforceConnector} from './connectors/salesforce.mjs';

const factories={hubspot:createHubSpotConnector,zoho:createZohoConnector,google_sheets:createSheetsConnector,salesforce:createSalesforceConnector};
const object=value=>value && typeof value==='object' && !Array.isArray(value);
const hash=value=>createHash('sha256').update(value).digest('hex');
const fail=(status,message)=>{throw new AppError(status,message);};
const sourceIdColumn='Source record ID';
const canonical=value=>JSON.stringify(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)));
const routineType=new Set(['string','text','textarea','picklist','multipicklist','enumeration','boolean','bool']);
const sensitive=/password|secret|token|credential|bank|account|payment|balance|invoice|amount|salary|credit|nationalinsurance|passport|medical|diagnos|health|ethnic|religion|gender|birth|^dob$|address|postcode|postalcode|zipcode|firstname|lastname|fullname|^name$|email|mobile|phone|identity|modifiedtime|systemmodstamp|approval|approved|decision|eligib|entitlement|status|owner|role|permission|^id$/i;
const unknownWrite=()=>({status:'needs_review',needsReview:true,message:'The external update could not be confirmed. Do not say it was saved or retry it. Ask the team to check the source.'});

// One immutable source per line. Credentials/configuration never enter agent snapshots or HTTP readbacks.
export class Connections {
 constructor({store,customers,encryptionKey='',adapters=factories,now=Date.now}){
  Object.assign(this,{store,customers,db:store.db,adapters,now});
  this.adapterCache=new Map();
  if(encryptionKey && !/^[a-f0-9]{64}$/i.test(encryptionKey))throw new Error('CONNECTOR_ENCRYPTION_KEY must be 64 hexadecimal characters.');
  this.key=encryptionKey ? Buffer.from(encryptionKey,'hex') : null;
  this.db.exec(`CREATE TABLE IF NOT EXISTS source_connections(id TEXT PRIMARY KEY,line_id TEXT UNIQUE NOT NULL REFERENCES lines(id),active INTEGER NOT NULL,value TEXT NOT NULL,secret TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS source_records(connection_id TEXT NOT NULL REFERENCES source_connections(id),reference TEXT NOT NULL,external_id TEXT NOT NULL,PRIMARY KEY(connection_id,reference),UNIQUE(connection_id,external_id));
   CREATE TABLE IF NOT EXISTS source_read_receipts(token_hash TEXT PRIMARY KEY,call_id TEXT NOT NULL,agent_id TEXT NOT NULL,connection_id TEXT NOT NULL,reference TEXT NOT NULL,policy_revision INTEGER NOT NULL,local_version INTEGER NOT NULL,source_version TEXT NOT NULL,fields_digest TEXT NOT NULL,expires INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS source_write_receipts(operation_id TEXT PRIMARY KEY,call_id TEXT NOT NULL,agent_id TEXT NOT NULL,connection_id TEXT NOT NULL,reference TEXT NOT NULL,fingerprint TEXT NOT NULL,state TEXT NOT NULL,value TEXT NOT NULL);
   CREATE UNIQUE INDEX IF NOT EXISTS source_write_inflight ON source_write_receipts(connection_id,reference) WHERE state IN ('checking','dispatching','unknown');
   CREATE UNIQUE INDEX IF NOT EXISTS source_write_call ON source_write_receipts(call_id) WHERE state IN ('checking','dispatching','unknown','confirmed');`);
 }
 row(lineId){const row=this.db.prepare('SELECT * FROM source_connections WHERE line_id=?').get(lineId);return row ? {...row,value:JSON.parse(row.value)} : null;}
 seal(id,lineId,value){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.key,iv);cipher.setAAD(Buffer.from(lineId+':'+id));
  const data=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]).toString('base64');
  return JSON.stringify({iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex'),data});
 }
 open(row){
  if(!this.key)fail(503,'Data connections are unavailable. Ask the operator to configure encryption.');
  try{const value=JSON.parse(row.secret),cipher=createDecipheriv('aes-256-gcm',this.key,Buffer.from(value.iv,'hex'));cipher.setAAD(Buffer.from(row.line_id+':'+row.id));cipher.setAuthTag(Buffer.from(value.tag,'hex'));return JSON.parse(Buffer.concat([cipher.update(Buffer.from(value.data,'base64')),cipher.final()]).toString('utf8'));}
  catch{fail(503,'The stored connection could not be unlocked. Ask the operator to review encryption.');}
 }
 adapter(row,{allowInactive=false}={}){
  if(!row || (!row.active && !allowInactive))fail(503,'This data connection is disconnected. No cached customer answer is available.');
  const cacheKey=row.id+':'+(row.value.writePolicy?.revision||0),saved=this.open(row);
  saved.config={...saved.config,writableFields:row.value.writePolicy?.enabled ? row.value.writePolicy.allowedFields : [],allowNonAtomicUpdates:false};
  if(!this.adapterCache.has(cacheKey))this.adapterCache.set(cacheKey,this.adapters[row.value.kind]({...saved,onRefreshToken:async refreshToken=>{
   if(typeof refreshToken!=='string' || !refreshToken || refreshToken.length>8192)fail(503,'Invalid rotated credential.');
   const current=this.row(row.line_id);if(current?.id!==row.id)fail(503,'The saved source no longer exists.');
   const secret=this.open(current);secret.credentials.refreshToken=refreshToken;
   const result=this.db.prepare('UPDATE source_connections SET secret=? WHERE id=? AND line_id=?').run(this.seal(row.id,row.line_id,secret),row.id,row.line_id);
   if(result.changes!==1)fail(503,'The rotated credential could not be persisted.');
  }}));
  return this.adapterCache.get(cacheKey);
 }
 candidates(line,metadata){
  return (metadata.fields||[]).filter(field=>(field.updateable===true || field.writable===true) && routineType.has(field.type) && field.key!==sourceIdColumn && field.key!==line.customerReferenceColumn && field.key!==line.customerPhoneColumn && !sensitive.test(field.key.replace(/[^a-z0-9]/gi,'')) && !sensitive.test(String(field.label||'').replace(/[^a-z0-9]/gi,''))).map(({key,label})=>({key,label:String(label||key).slice(0,80)}));
 }
 capabilities(line,metadata){return {writeSupported:metadata.autoWriteSupported===true && metadata.conditionalUpdates===true,writableCandidates:this.candidates(line,metadata)};}
 status(lineId){
  const line=this.store.line(lineId),row=this.row(lineId);
  const policy=row?.value.writePolicy,writesEnabled=!!(row?.active && policy?.enabled),writableCandidates=(row?.value.writableCandidates||[]).filter(candidate=>candidate.key!==line.customerReferenceColumn && candidate.key!==line.customerPhoneColumn && line.customerFields.some(field=>field.source===candidate.key && field.readable));
  return {configured:!!this.key,connected:!!row?.active,readOnly:!writesEnabled,revision:line.revision,kind:row?.value.kind||'',label:row?.value.label||'',columns:row?.value.columns||[],fields:row?.value.fields||[],recordCount:row ? this.db.prepare('SELECT count(*) AS n FROM source_records WHERE connection_id=?').get(row.id).n : 0,lastSyncAt:row?.value.lastSyncAt||null,writeSupported:!!row?.value.writeSupported,writesEnabled,allowedWriteFields:policy?.allowedFields||[],writeRevision:policy?.revision||0,writableCandidates,message:row ? row.active ? writesEnabled ? 'Routine approved CRM fields may be updated by a freshly prepared, verified agent. Native timestamp preconditions are not strong version locks; uncertain writes require team review.' : 'Read-only connected source. Verified calls require a fresh source check; CRM and sheet writes are not enabled.' : 'Source disconnected. Customer access is unavailable; reconnect the same source to restore it.' : 'Connect a source on an empty, unprepared line. Credentials are encrypted on the server.'};
 }
 validateConfig(line,input={}){
  if(input.customerConnectionId!==undefined && input.customerConnectionId!==line.customerConnectionId)fail(403,'The data connection is managed by the server.');
  if(input.customerConnectionWriteRevision!==undefined && input.customerConnectionWriteRevision!==line.customerConnectionWriteRevision)fail(403,'Source write permissions are managed by the server.');
  const row=this.row(line.id);if(!row)return;
  const next={...line,...input};
  const allowed=new Set(row.value.writePolicy?.enabled ? row.value.writePolicy.allowedFields : []);
  if(next.customerCreateEnabled || !Array.isArray(next.customerFields) || next.customerFields.some(f=>f?.writable && (!f.readable || !allowed.has(f.source) || f.source===next.customerReferenceColumn || f.source===next.customerPhoneColumn)))fail(400,'Connected sources allow only explicitly approved routine fields. Record creation, identity changes and unapproved editable fields are disabled.');
 }
 async connect(lineId,input){
  if(!this.key)fail(503,'Configure CONNECTOR_ENCRYPTION_KEY on the server before connecting a source.');
  const line=this.store.line(lineId);this.store.checkRevision(line,input.revision);
  if(this.row(lineId) || this.customers.count(lineId) || line.prepared || line.live)fail(409,'Use a new empty, unprepared line for this data source. Existing data and deployed agents cannot be repointed.');
  if(!Object.hasOwn(this.adapters,input.kind) || !object(input.credentials) || !object(input.config))fail(400,'Choose a supported source and supply its credentials and configuration.');
  if(typeof input.label!=='string' || !input.label.trim() || input.label.length>100 || /[\r\n\u0000-\u001f]/.test(input.label))fail(400,'Give this connection a short descriptive label.');
  if(JSON.stringify([input.credentials,input.config]).length>40000)fail(400,'Connection settings are too large.');
  if(input.config.allowNonAtomicUpdates===true || (input.config.writableFields?.length))fail(400,'Connections start read-only. Use the separately reviewed update policy to approve routine fields.');
  if(input.kind!=='google_sheets' && (!Array.isArray(input.config.fields) || !input.config.fields.length))fail(400,'Select the CRM properties to make available for customer mapping.');
  const config={...input.config,writableFields:[],allowNonAtomicUpdates:false};let credentials={...input.credentials};
  const metadata=await this.adapters[input.kind]({config,credentials,onRefreshToken:async refreshToken=>{credentials={...credentials,refreshToken};}}).inspect();
  if(!Array.isArray(metadata.fields) || !metadata.fields.length)fail(502,'The source did not provide a usable field schema.');
  const selected=input.kind==='google_sheets' ? metadata.fields : metadata.fields.filter(field=>config.fields.includes(field.key));
  const fields=selected.map(field=>({key:field.key,label:String(field.label||field.key).slice(0,200),type:String(field.type||'text').slice(0,40),writable:false}));
  if(fields.some(f=>typeof f.key!=='string' || f.key.length>80 || f.key===sourceIdColumn) || new Set(fields.map(f=>f.key)).size!==fields.length)fail(400,'The source schema has unsupported or duplicate column names.');
  if(input.kind!=='google_sheets')fields.unshift({key:sourceIdColumn,label:sourceIdColumn,type:'text',writable:false});
  if(metadata.headerVersion)config.headerVersion=metadata.headerVersion;
  const id=randomUUID(),value={kind:input.kind,label:input.label.trim(),fields,columns:fields.map(f=>f.key),createdAt:new Date(this.now()).toISOString(),lastSyncAt:null,...this.capabilities(line,{...metadata,fields:selected})};
  this.store.checkRevision(this.store.line(lineId),input.revision);
  this.db.exec('BEGIN IMMEDIATE');
  try{
   this.db.prepare('INSERT INTO source_connections VALUES(?,?,?,?,?)').run(id,lineId,1,JSON.stringify(value),this.seal(id,lineId,{config,credentials}));
   this.store.write({...line,customerConnectionId:id,customerCreateEnabled:false,customerFields:line.customerFields.map(f=>({...f,writable:false})),revision:line.revision+1,updatedAt:new Date(this.now()).toISOString()});
   this.db.exec('COMMIT');
  }catch(error){this.db.exec('ROLLBACK');throw error;}
  return {...this.status(lineId),line:this.store.line(lineId)};
 }
 async configureWrites(lineId,input){
  const line=this.store.line(lineId);this.store.checkRevision(line,input.revision);const row=this.row(lineId);if(!row)fail(404,'Connect a customer source before configuring its write policy.');this.active(row);
  if(typeof input.enabled!=='boolean' || !Array.isArray(input.allowedFields) || input.allowedFields.length>20 || input.allowedFields.some(key=>typeof key!=='string') || new Set(input.allowedFields).size!==input.allowedFields.length || (input.enabled && !input.allowedFields.length))fail(400,'Choose an explicit write switch and up to twenty distinct approved source fields.');
  let capabilities={writeSupported:!!row.value.writeSupported,writableCandidates:row.value.writableCandidates||[]};
  if(input.enabled){
   const secret=this.open(row),adapter=this.adapters[row.value.kind]({...secret,config:{...secret.config,writableFields:input.allowedFields,allowNonAtomicUpdates:false}}),metadata=await adapter.inspect();
   capabilities=this.capabilities(line,metadata);
   if(!capabilities.writeSupported)fail(403,'This provider does not support reviewed conditional autonomous writes. Keep it read-only.');
   if(input.allowedFields.some(key=>!capabilities.writableCandidates.some(field=>field.key===key) || !line.customerFields.some(field=>field.source===key && field.readable)))fail(403,'Only mapped, readable routine fields may be approved. Identity, private, sensitive and unsupported fields cannot be changed.');
  }
  this.active(row);this.store.checkRevision(this.store.line(lineId),input.revision);
  const policy={revision:(row.value.writePolicy?.revision||0)+1,enabled:input.enabled,allowedFields:input.enabled ? [...input.allowedFields].sort() : []};
  const value={...row.value,...capabilities,writePolicy:policy},customerFields=line.customerFields.map(field=>({...field,writable:field.writable && policy.enabled && policy.allowedFields.includes(field.source)}));
  this.db.exec('BEGIN IMMEDIATE');try{
   this.db.prepare('UPDATE source_connections SET value=? WHERE id=?').run(JSON.stringify(value),row.id);
   this.store.write({...line,customerFields,customerConnectionWriteRevision:policy.revision,revision:line.revision+1,updatedAt:new Date(this.now()).toISOString()});
   this.db.prepare('DELETE FROM source_read_receipts WHERE connection_id=?').run(row.id);
   this.db.exec('COMMIT');
  }catch(error){this.db.exec('ROLLBACK');throw error;}
  return {...this.status(lineId),line:this.store.line(lineId)};
 }
 disconnect(lineId,input){
  const line=this.store.line(lineId);this.store.checkRevision(line,input.revision);if(!this.row(lineId))fail(404,'No data source is connected to this line.');
  this.db.exec('BEGIN IMMEDIATE');try{this.db.prepare('UPDATE source_connections SET active=0 WHERE line_id=?').run(lineId);this.db.prepare("UPDATE customer_access SET status='ended',token_hash=NULL WHERE line_id=?").run(lineId);this.db.prepare('DELETE FROM source_read_receipts WHERE connection_id=?').run(this.row(lineId).id);this.store.write({...line,revision:line.revision+1,updatedAt:new Date(this.now()).toISOString()});this.db.exec('COMMIT');}catch(error){this.db.exec('ROLLBACK');throw error;}
  return {...this.status(lineId),line:this.store.line(lineId)};
 }
 async reconnect(lineId,input){
  const line=this.store.line(lineId);this.store.checkRevision(line,input.revision);const row=this.row(lineId);
  if(!row)fail(404,'No saved source is available to reconnect.');
  if(input.credentials!==undefined || input.config!==undefined || input.kind!==undefined)fail(400,'Reconnect restores the same saved source only; credentials and configuration cannot be replaced.');
  const adapter=this.adapter(row,{allowInactive:true}),metadata=await adapter.inspect();
  for(const expected of row.value.fields.filter(field=>field.key!==sourceIdColumn)){
   if(!metadata.fields?.some(field=>field.key===expected.key && String(field.type||'text')===expected.type))fail(409,'The source schema changed. A reviewed new source mapping is required.');
  }
  this.store.checkRevision(this.store.line(lineId),input.revision);
  if(this.row(lineId)?.id!==row.id)fail(409,'The saved source changed or was removed during reconnection.');
  const value={...row.value,...this.capabilities(line,metadata)};
  this.db.exec('BEGIN IMMEDIATE');try{this.db.prepare('UPDATE source_connections SET active=1,value=? WHERE id=?').run(JSON.stringify(value),row.id);this.store.write({...line,revision:line.revision+1,updatedAt:new Date(this.now()).toISOString()});this.db.exec('COMMIT');}catch(error){this.db.exec('ROLLBACK');throw error;}
  return {...this.status(lineId),line:this.store.line(lineId)};
 }
 project(row,record){
  if(!record || typeof record.id!=='string' || !record.id || record.id.length>200 || typeof record.version!=='string' || record.version.length>200 || !object(record.fields))fail(502,'The source returned an invalid customer record.');
  const fields={...record.fields};if(row.value.kind!=='google_sheets')fields[sourceIdColumn]=record.id;
  return parseCustomerImport('json',JSON.stringify([fields]))[0];
 }
 async sync(lineId,input){
  const line=this.store.line(lineId);this.store.checkRevision(line,input.revision);this.validateConfig(line);
  if(this.customers.count(lineId))fail(409,'Initial source import is already complete. Verified calls check the source directly; existing customer records are never overwritten by another import.');
  const row=this.row(lineId),adapter=this.adapter(row),records=[],seen=new Set();let cursor=null;
  do{
   const page=await adapter.list({cursor,limit:100});
   if(!Array.isArray(page.records) || page.records.length>100 || (page.nextCursor!==null && typeof page.nextCursor!=='string'))fail(502,'The source returned an invalid customer page.');
   records.push(...page.records);if(records.length>500 || (records.length===500 && page.nextCursor))fail(400,'Initial connection import supports at most 500 customers. Use a smaller dedicated source; no partial import was performed.');
   cursor=page.nextCursor;if(cursor && seen.has(cursor))fail(502,'The source repeated a page. No import was performed.');if(cursor)seen.add(cursor);
   if(seen.size>5)fail(400,'The source exceeds the bounded prototype import.');
  }while(cursor);
  if(new Set(records.map(record=>record.id)).size!==records.length)fail(409,'The source returned duplicate customer IDs. No import was performed.');
  const data=JSON.stringify(records.map(record=>this.project(row,record))),preview=this.customers.import(lineId,{revision:line.revision,format:'json',data});
  const digest=hash(JSON.stringify([row.id,line.revision,records]));
  this.active(row);
  const result={...preview,digest,message:'Initial read-only source import. Confirm this exact preview; verified telephone calls will recheck the authoritative source. No external data is changed.'};
  if(input.confirmed!==true)return result;
  if(input.digest!==digest)fail(409,'The source or mapping changed. Preview and confirm again.');
  this.active(row);
  const imported=this.customers.import(lineId,{revision:line.revision,format:'json',data,confirmed:true,digest:preview.digest},{onImport:()=>{
   for(const record of records){const fields=this.project(row,record),reference=fields[line.customerReferenceColumn];this.db.prepare('INSERT INTO source_records VALUES(?,?,?)').run(row.id,reference,record.id);}
   this.db.prepare('UPDATE source_connections SET value=? WHERE id=?').run(JSON.stringify({...row.value,lastSyncAt:new Date(this.now()).toISOString()}),row.id);
   this.db.prepare("UPDATE customer_records SET value=json_set(value,'$.source',?,'$.sourceConnectionId',?) WHERE line_id=?").run(row.value.label,row.id,lineId);
  }});
  return {...imported,...this.status(lineId),line:this.store.line(lineId)};
 }
 active(row){const latest=this.row(row.line_id);if(!latest?.active || latest.id!==row.id)fail(503,'The source connection is no longer available. No cached customer answer is permitted.');}
 preparation(line){
  const row=this.row(line.id);if(!row)return null;this.validateConfig(line);
  if(!row.active || !this.key)fail(503,'Reconnect the source before preparing this agent.');
  if(!this.status(line.id).recordCount)fail(409,'Preview and import the connected source before preparing its agent.');
  return row.id;
 }
 forCall(call){
  const profile=this.customers.context(call),row=this.row(profile.id);
  if(!row && !profile.customerConnectionId)return null;
  if(!row || row.id!==profile.customerConnectionId)fail(403,'This agent has no approved binding to the customer source. Prepare its reviewed configuration first.');
  this.active(row);return {profile,row};
 }
 async fetchRecord(call,reference){
  const context=this.forCall(call);if(!context)return null;
  const {profile,row}=context,link=this.db.prepare('SELECT external_id FROM source_records WHERE connection_id=? AND reference=?').get(row.id,reference);
  if(!link)return null;
  let record;try{record=await this.adapter(row).read(link.external_id);}catch(error){if(error instanceof AppError)throw error;fail(502,'The connected source could not be checked. No cached answer is available.');}
  this.active(row);this.customers.context(call);
  if(record.id!==link.external_id)fail(502,'The source returned a different customer. Access was refused.');
  const values=this.project(row,record),phone=values[profile.customerPhoneColumn],local=this.customers.record(profile.id,reference);
  if(values[profile.customerReferenceColumn]!==reference || !supportedNumber(phone) || !local)fail(409,'The source identity mapping changed. Ask the team to review this record.');
  if(phone!==local.phone){
   // A changed phone is an identity change, not an ordinary field refresh. Never redirect approval to an unreviewed contact.
   fail(403,'The registered contact changed. The team must review the identity mapping before a new verified call.');
  }
  const fields=Object.fromEntries(profile.customerFields.filter(f=>f.readable).map(field=>{
   if(!Object.hasOwn(values,field.source))fail(409,'A mapped source field disappeared. Review the connection.');return [field.key,values[field.source]];
  }));
  return {fields,record,row,profile,reference,checkedAt:new Date(this.now()).toISOString()};
 }
 publicRead(current){
  return {fields:current.fields,source:{label:current.row.value.label,kind:current.row.value.kind,checkedAt:current.checkedAt,version:current.record.version,fresh:true,readOnly:true},sourceNotice:'Checked directly with the connected source for this request. No CRM or spreadsheet change has been made by this read.'};
 }
 async fresh(call,reference){const current=await this.fetchRecord(call,reference);return current ? this.publicRead(current) : null;}
 writeFields(profile,row){
  const policy=row.value.writePolicy;
  if(!policy?.enabled || !row.value.writeSupported || profile.customerConnectionWriteRevision!==policy.revision)return [];
  return profile.customerFields.filter(field=>field.readable && field.writable && policy.allowedFields.includes(field.source) && field.source!==profile.customerReferenceColumn && field.source!==profile.customerPhoneColumn && row.value.writableCandidates?.some(candidate=>candidate.key===field.source));
 }
 digest(record){return createHmac('sha256',this.key).update(JSON.stringify([record.id,record.version,canonical(record.fields)])).digest('hex');}
 writeContext(call){
  const context=this.forCall(call),verified=this.customers.verified(call);
  if(!context || !verified.record)fail(403,'A verified existing source customer is required.');
  const fields=this.writeFields(context.profile,context.row);
  if(!fields.length)fail(403,'This prepared agent has no current approved CRM write permission.');
  return {...context,...verified,fields};
 }
 replayWrite(receipt){
  const value=JSON.parse(receipt.value);
  if(receipt.state==='rejected')fail(value.errorStatus||409,value.message);
  return receipt.state==='confirmed' ? value : unknownWrite();
 }
 async requestAccess(call,args){
  const context=this.forCall(call);if(context){
   if(args?.mode!=='existing' || args.confirmed!==true || typeof args.customerReference!=='string')fail(400,'Connected sources support verified existing customers only. Ask permission first.');
   if(!this.customers.access(call,context.profile))await this.fresh(call,args.customerReference.trim());
  }
  return this.customers.requestAccess(call,args);
 }
 async approval(token,confirmed){
  // Validate the link before doing any source I/O; never accept a client-supplied customer ID here.
  this.customers.approval(token,false);
  const access=this.db.prepare('SELECT * FROM customer_access WHERE token_hash=?').get(hash(token));
  const call={call_id:access.call_id,agent_id:access.agent_id,call_type:'phone_call',direction:'inbound',call_status:'ongoing'};
  await this.fresh(call,access.reference);
  return this.customers.approval(token,confirmed);
 }
 async read(call){
  const context=this.forCall(call),result=this.customers.read(call);if(!context || result.status!=='verified')return result;
  const current=await this.fetchRecord(call,result.customerReference),verified=this.customers.verified(call);
  if(!current)fail(403,'This customer has no approved source binding.');
  const row=this.row(context.profile.id),fields=this.writeFields(context.profile,row),visible=this.publicRead(current);
  if(!fields.length)return {...result,...visible,writableFields:[],needsCreation:false};
  const writeVersion=randomBytes(32).toString('hex');
  this.db.prepare('DELETE FROM source_read_receipts WHERE expires<? OR call_id=?').run(this.now(),call.call_id);
  this.db.prepare('INSERT INTO source_read_receipts VALUES(?,?,?,?,?,?,?,?,?,?)').run(hash(writeVersion),call.call_id,call.agent_id,row.id,result.customerReference,row.value.writePolicy.revision,result.version,current.record.version,this.digest(current.record),Math.min(verified.access.expires,this.now()+120000));
  return {...result,...visible,writeVersion,writableFields:fields.map(field=>field.key),needsCreation:false,source:{...visible.source,readOnly:false},sourceNotice:'Fresh source read. Only the listed routine fields may be changed after explicit agreement using this read version. A read is not an update; source timestamp checks are not strong version locks.'};
 }
 async save(call,args){
  if(!this.forCall(call))return this.customers.save(call,args);
  const context=this.writeContext(call),{row,profile,access,record}=context;
  if(!object(args) || args.confirmed!==true || !Number.isInteger(args.version) || typeof args.writeVersion!=='string' || !/^[a-f0-9]{64}$/.test(args.writeVersion) || !object(args.changes) || !Object.keys(args.changes).length || Object.keys(args.changes).length>20)fail(400,'Read the current CRM record, read back the exact proposed changes and obtain agreement before saving.');
  const permitted=new Map(context.fields.map(field=>[field.key,field]));
  if(Object.entries(args.changes).some(([key,value])=>!permitted.has(key) || typeof value!=='string' || !value.trim() || value.length>1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)))fail(400,'Only agreed text changes to approved routine fields may be saved. Identity, private and unmapped fields are blocked.');
  const changes=Object.fromEntries(Object.entries(args.changes).sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>[key,value.trim()])),operationId=hash(args.writeVersion);
  const fingerprint=createHmac('sha256',this.key).update(JSON.stringify([call.call_id,call.agent_id,row.id,access.reference,args.version,operationId,changes])).digest('hex');
  const previous=this.db.prepare('SELECT * FROM source_write_receipts WHERE operation_id=?').get(operationId);
  if(previous){if(previous.call_id!==call.call_id || previous.agent_id!==call.agent_id || previous.connection_id!==row.id || previous.reference!==access.reference || previous.fingerprint!==fingerprint)fail(409,'This read version already has a different operation. Read again and review the proposed change.');return this.replayWrite(previous);}
  const receipt=this.db.prepare('SELECT * FROM source_read_receipts WHERE token_hash=?').get(operationId);
  if(!receipt || receipt.call_id!==call.call_id || receipt.agent_id!==call.agent_id || receipt.connection_id!==row.id || receipt.reference!==access.reference || receipt.policy_revision!==row.value.writePolicy.revision || receipt.expires<=this.now() || receipt.local_version!==args.version || record.version!==args.version)fail(409,'This CRM read version is stale or belongs to another call. Read again and reconfirm the changes.');
  if(this.db.prepare("SELECT 1 FROM source_write_receipts WHERE call_id=? AND state IN ('checking','dispatching','unknown','confirmed')").get(call.call_id))fail(409,'This call already has a successful or unresolved update. Do not submit another change.');
  if(this.db.prepare("SELECT 1 FROM source_write_receipts WHERE connection_id=? AND reference=? AND state IN ('checking','dispatching','unknown')").get(row.id,access.reference))fail(409,'This customer has an in-progress or uncertain update. The team must review it before another write.');
  const audit=(status,extra={})=>this.customers.audit(profile.id,access.reference,null,{kind:'source_update',callId:call.call_id,operationId,source:row.value.label,status,fields:Object.keys(changes),...extra});
  this.db.exec('BEGIN IMMEDIATE');try{
   this.db.prepare('INSERT INTO source_write_receipts VALUES(?,?,?,?,?,?,?,?)').run(operationId,call.call_id,call.agent_id,row.id,access.reference,fingerprint,'checking',JSON.stringify(unknownWrite()));
   audit('pending',{needsReview:true});this.db.exec('COMMIT');
  }catch(error){this.db.exec('ROLLBACK');if(String(error.code||'').includes('CONSTRAINT'))fail(409,'Another update is in progress for this customer.');throw error;}
  let dispatched=false;
  try{
   const current=await this.fetchRecord(call,access.reference);
   if(!current || current.record.version!==receipt.source_version || this.digest(current.record)!==receipt.fields_digest)fail(409,'The CRM record changed after it was read. Read again and reconfirm the changes.');
   this.writeContext(call);if(receipt.expires<=this.now())fail(409,'The reviewed read expired. Read again and reconfirm.');
   const providerChanges=Object.fromEntries(Object.entries(changes).map(([key,value])=>[permitted.get(key).source,value]));
   this.db.prepare("UPDATE source_write_receipts SET state='dispatching' WHERE operation_id=?").run(operationId);dispatched=true;
   await this.adapter(this.row(profile.id)).update(current.record.id,{changes:providerChanges,expectedVersion:current.record.version,expectedFields:current.record.fields,beforeWrite:()=>{
    const latest=this.writeContext(call);if(latest.row.id!==row.id || latest.row.value.writePolicy.revision!==receipt.policy_revision || latest.record.version!==args.version || receipt.expires<=this.now())fail(409,'The reviewed permission, record or read version changed before dispatch. Read again and reconfirm.');
   }});
   const after=await this.fetchRecord(call,access.reference);this.writeContext(call);
   if(!after || Object.entries(providerChanges).some(([key,value])=>after.record.fields[key]!==value))throw new Error('Authoritative readback did not match.');
   const latest=this.customers.record(profile.id,access.reference);if(latest.version!==args.version)throw new Error('Local customer version changed during external write.');
   const result={status:'updated',customerKey:this.customers.record(profile.id,access.reference).customer_key,customerReference:access.reference,version:args.version+1,source:{label:row.value.label,kind:row.value.kind,version:after.record.version,checkedAt:after.checkedAt},message:'The agreed fields were updated and checked in the connected CRM.'};
   const value={...latest.value,fields:{...latest.value.fields,...changes},source:row.value.label,updatedAt:after.checkedAt,sourceCheckedAt:after.checkedAt,sourceVersion:after.record.version};
   this.db.exec('BEGIN IMMEDIATE');try{
    const changed=this.db.prepare('UPDATE customer_records SET version=?,value=? WHERE line_id=? AND reference=? AND version=?').run(result.version,JSON.stringify(value),profile.id,access.reference,args.version);if(changed.changes!==1)throw new Error('Local mirror changed.');
    this.db.prepare("UPDATE source_write_receipts SET state='confirmed',value=? WHERE operation_id=?").run(JSON.stringify(result),operationId);audit('updated',{sourceVersion:after.record.version,checkedAt:after.checkedAt});this.db.exec('COMMIT');
   }catch(error){this.db.exec('ROLLBACK');throw error;}
   return result;
  }catch(error){
   const rejected=!dispatched || error.writeOutcome==='rejected';
   const result=rejected ? {status:'rejected',errorStatus:[400,403,409,429,503].includes(error.status) ? error.status : 409,message:'The CRM change was rejected or the reviewed record changed. No update was confirmed. Read the record again and obtain agreement before a new attempt.'} : unknownWrite();
   this.db.exec('BEGIN IMMEDIATE');try{this.db.prepare('UPDATE source_write_receipts SET state=?,value=? WHERE operation_id=?').run(rejected ? 'rejected' : 'unknown',JSON.stringify(result),operationId);audit(result.status,{needsReview:!rejected});this.db.exec('COMMIT');}catch(storageError){this.db.exec('ROLLBACK');return unknownWrite();}
   if(rejected)fail(result.errorStatus,result.message);return result;
  }
 }
}
