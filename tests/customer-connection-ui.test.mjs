import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const code=source.slice(source.indexOf('// Customer source setup never'),source.indexOf('function fillOnboarding()'));
const secrets=['data-source-token','data-source-client-id','data-source-client-secret','data-source-refresh-token'];
function fixture(api=async()=>({})) {
  const nodes=new Map(),mapped=[];
  const node=selector=>{
    if(!nodes.has(selector))nodes.set(selector,{value:'',textContent:'',hidden:false,disabled:false,checked:false,required:false,children:[],listeners:{},
      addEventListener(type,handler){this.listeners[type]=handler;},
      emit(type,props={}){return this.listeners[type]?.({currentTarget:this,preventDefault(){},...props});},
      focus(){this.focused=true;},setAttribute(key,value){this[key]=value;},
      reset(){node('#data-source-kind').value='hubspot';node('#data-source-label').value='';secrets.forEach(id=>node('#'+id).value='');},
      replaceChildren(...children){this.children=children;},querySelectorAll(){return this.children;},reportValidity(){return true;},scrollIntoView(){},
    });return nodes.get(selector);
  };
  node('#data-source-kind').value='hubspot';node('#data-source-region').value='eu';
  const rows={a:{id:'a',revision:1},b:{id:'b',revision:1,customerConnectionId:'conn-b'}};
  const context=vm.createContext({$:node,document:{querySelectorAll:()=>secrets.map(id=>node('#'+id))},currentId:'a',status:{authenticated:true},busy:false,callActive:false,dirty:false,
    line:()=>rows[context.currentId],api,
    formatDate:value=>value,notify(){},fillForm(){},showView(){},
    replaceLine(row){rows[row.id]=row;},setBusy(value){context.busy=value;context.renderDataConnectionState();},
    renderCustomerMapping(columns){mapped.push(columns);},
    invalidateCustomerPreview(){vm.runInContext('customerPreview=null;',context);},
    window:{confirm:()=>{throw new Error('Native confirmation must not be used for customer sources.');}},
  });
  vm.runInContext("let dataDisconnectLine=null;let dataConnection=null,dataConnectionLine=null,dataConnectionRequest=0,dataConnectionLoading=false,dataConnectionError='';let customerLoad=0,customerUpload=null,customerPreview=null;"+code,context);
  return {context,node,rows,mapped,get:expression=>vm.runInContext(expression,context),set:expression=>vm.runInContext(expression,context)};
}

test('changing company lines clears credentials, previews, records and stale source schemas',()=>{
  const f=fixture();secrets.forEach(id=>f.node('#'+id).value='private-token');
  f.node('#customer-record').textContent='private customer';f.node('#customer-preview-result').textContent='private sample';
  f.set("customerPreview={secret:'old'};customerUpload={data:'old'};dataConnection={columns:['Old account']};dataConnectionLine='a';");
  f.context.currentId='b';f.context.resetDataConnection();
  secrets.forEach(id=>assert.equal(f.node('#'+id).value,''));
  assert.equal(f.node('#customer-record').textContent,'');assert.equal(f.node('#customer-preview-result').textContent,'');
  assert.equal(f.get('customerPreview'),null);assert.equal(f.get('customerUpload'),null);assert.equal(f.get('dataConnection'),null);
  assert.equal(f.node('#customer-import').disabled,true);assert.equal(f.node('#customer-file-controls').hidden,true);
});

test('a late response from a previous line cannot replace the current connection or mapping',async()=>{
  let first,second;const f=fixture(path=>new Promise(resolve=>{if(path.includes('/a/'))first=resolve;else second=resolve;}));
  const a=f.context.loadDataConnection();f.context.currentId='b';f.context.resetDataConnection();const b=f.context.loadDataConnection();
  second({configured:true,connected:true,label:'Company B',columns:['B record'],recordCount:0});await b;
  first({configured:true,connected:true,label:'Company A',columns:['A private record'],recordCount:0});await a;
  assert.equal(f.get('dataConnection.label'),'Company B');assert.equal(f.get('dataConnectionLine'),'b');
  assert.deepEqual(f.mapped.map(x=>[...x]),[['B record']]);assert.match(f.node('#data-source-status').textContent,/Company B/);
});

test('provider changes erase secrets and a successful connection submits read-only configuration',async()=>{
  let submitted;const f=fixture(async(path,method,body)=>{submitted={path,method,body};return {configured:true,connected:true,label:'Example CRM',columns:['Source record ID','Phone'],line:{id:'a',revision:2,customerConnectionId:'conn-a'}};});
  f.node('#data-source-token').value='previous-provider-secret';f.node('#data-source-kind').value='zoho';f.node('#data-source-kind').emit('change');
  assert.equal(f.node('#data-source-token').value,'');assert.equal(f.node('#data-source-token').required,false);assert.equal(f.node('#data-source-client-id').required,true);
  f.node('#data-source-client-id').value='id';f.node('#data-source-client-secret').value='secret';f.node('#data-source-refresh-token').value='refresh';f.node('#data-source-label').value='Example CRM';
  await f.node('#data-source-form').emit('submit');
  assert.equal(submitted.path,'/api/lines/a/connection');assert.equal(submitted.body.kind,'zoho');assert.equal(submitted.body.config.region,'eu');
  assert.deepEqual([...submitted.body.config.writableFields],[]);assert.equal(submitted.body.credentials.refreshToken,'refresh');
  secrets.forEach(id=>assert.equal(f.node('#'+id).value,''));assert.equal(f.rows.a.customerConnectionId,'conn-a');assert.equal(f.get('dataConnectionLine'),'a');
});

test('bound sources prohibit file imports, editable new records and reimport after initial sync',()=>{
  const f=fixture();f.context.currentId='b';
  f.set("dataConnectionLine='b';dataConnection={configured:true,connected:true,recordCount:25,label:'Example'};customerPreview={payload:{}};");
  f.node('#customer-create').checked=true;f.context.renderDataConnectionState();
  assert.equal(f.node('#customer-create').checked,false);assert.equal(f.node('#customer-create').disabled,true);
  assert.equal(f.node('#customer-file-controls').hidden,true);assert.equal(f.node('#customer-preview').disabled,true);assert.equal(f.node('#customer-import').disabled,true);
  f.set('dataConnection.connected=false;');f.context.renderDataConnectionState();
  assert.equal(f.node('#data-source-reconnect').hidden,false);assert.equal(f.node('#data-source-disconnect').hidden,true);assert.match(f.node('#data-source-status').textContent,/Disconnected/);
});

test('connection status failure disables source imports rather than trusting an old healthy result',async()=>{
  const f=fixture(async()=>{throw new Error('Connection status unavailable.');});f.context.currentId='b';
  f.set("dataConnectionLine='b';dataConnection={configured:true,connected:true,recordCount:0};");await f.context.loadDataConnection();
  assert.equal(f.get('dataConnection'),null);assert.equal(f.node('#customer-preview').disabled,true);assert.equal(f.node('#data-source-status').textContent,'Connection status unavailable.');
});

test('Salesforce setup sends the selected environment and instance with an explicit read-only field list',async()=>{
  let body;const f=fixture(async(path,method,input)=>{body=input;return {configured:true,connected:true,label:'Salesforce demo',columns:['Source record ID','MobilePhone'],line:{id:'a',revision:2,customerConnectionId:'salesforce-a'}};});
  f.node('#data-source-kind').value='salesforce';f.node('#data-source-kind').emit('change');
  f.node('#data-source-salesforce-environment').value='sandbox';f.node('#data-source-salesforce-instance').value='https://example--demo.sandbox.my.salesforce.com';
  f.node('#data-source-client-id').value='id';f.node('#data-source-client-secret').value='secret';f.node('#data-source-refresh-token').value='refresh';f.node('#data-source-label').value='Salesforce demo';
  assert.equal(f.node('#data-source-salesforce').hidden,false);assert.equal(f.node('#data-source-region-label').hidden,true);assert.equal(f.node('#data-source-salesforce-instance').required,true);
  await f.node('#data-source-form').emit('submit');
  assert.equal(body.kind,'salesforce');assert.equal(body.config.environment,'sandbox');assert.equal(body.config.instanceUrl,'https://example--demo.sandbox.my.salesforce.com');
  assert.ok(body.config.fields.includes('MobilePhone'));assert.deepEqual([...body.config.writableFields],[]);assert.equal(Object.hasOwn(body.config,'region'),false);
});

test('disconnect opens an inline confirmation; Cancel and Escape dismiss without a request',async()=>{
  const requests=[],f=fixture(async(...args)=>{requests.push(args);return {};});f.context.currentId='b';
  f.set("dataConnectionLine='b';dataConnection={configured:true,connected:true,label:'CRM'};");f.context.renderDataConnectionState();
  await f.node('#data-source-disconnect').emit('click');
  assert.equal(f.node('#data-source-disconnect-confirmation').hidden,false);assert.equal(f.node('#data-source-disconnect')['aria-expanded'],'true');assert.equal(f.node('#data-source-disconnect-cancel').focused,true);assert.equal(requests.length,0);
  await f.node('#data-source-disconnect-cancel').emit('click');
  assert.equal(f.node('#data-source-disconnect-confirmation').hidden,true);assert.equal(f.node('#data-source-disconnect').focused,true);assert.equal(f.get('dataDisconnectLine'),null);
  await f.node('#data-source-disconnect').emit('click');let prevented=false;
  await f.node('#data-source-disconnect-confirmation').emit('keydown',{key:'Escape',preventDefault(){prevented=true;}});
  assert.equal(prevented,true);assert.equal(f.node('#data-source-disconnect-confirmation').hidden,true);assert.equal(requests.length,0);
});

test('only explicit inline confirmation disconnects and returns focus to reconnect',async()=>{
  const requests=[],f=fixture(async(path,method,body)=>{requests.push({path,method,body});return {configured:true,connected:false,label:'CRM',line:{id:'b',revision:2,customerConnectionId:'conn-b'}};});f.context.currentId='b';
  f.set("dataConnectionLine='b';dataConnection={configured:true,connected:true,label:'CRM'};");f.context.renderDataConnectionState();
  await f.node('#data-source-disconnect').emit('click');await f.node('#data-source-disconnect-confirm').emit('click');
  assert.equal(requests.length,1);assert.equal(requests[0].path,'/api/lines/b/connection/disconnect');assert.equal(requests[0].method,'POST');assert.equal(requests[0].body.revision,1);
  assert.equal(f.node('#data-source-disconnect-confirmation').hidden,true);assert.equal(f.node('#data-source-reconnect').hidden,false);assert.equal(f.node('#data-source-reconnect').focused,true);assert.match(f.node('#data-source-status').textContent,/Reconnect the same source/);
});

test('line changes and signout invalidate an outstanding disconnect confirmation',async()=>{
  const requests=[],f=fixture(async(...args)=>{requests.push(args);return {};});f.context.currentId='b';
  f.set("dataConnectionLine='b';dataConnection={configured:true,connected:true,label:'CRM'};");
  await f.node('#data-source-disconnect').emit('click');f.context.currentId='a';f.context.resetDataConnection();
  assert.equal(f.node('#data-source-disconnect-confirmation').hidden,true);await f.node('#data-source-disconnect-confirm').emit('click');assert.equal(requests.length,0);
  f.context.currentId='b';f.set("dataConnectionLine='b';dataConnection={configured:true,connected:true,label:'CRM'};");await f.node('#data-source-disconnect').emit('click');
  f.context.status.authenticated=false;f.context.resetDataConnection();await f.node('#data-source-disconnect-confirm').emit('click');
  assert.equal(f.node('#data-source-disconnect-confirmation').hidden,true);assert.equal(f.get('dataDisconnectLine'),null);assert.equal(requests.length,0);
});

test('CRM write policy requires explicit submission and never carries to a different line',async()=>{
 let request;const f=fixture(async(path,method,body)=>{request={path,method,body};return {configured:true,connected:true,writeSupported:true,writesEnabled:true,allowedWriteFields:['Service_Request'],writableCandidates:[{key:'Service_Request',label:'Service request'}],line:{id:'b',revision:2,customerConnectionId:'conn-b',customerConnectionWriteRevision:1}};});
 f.context.currentId='b';f.set("dataConnectionLine='b';dataConnection={configured:true,connected:true,writeSupported:true,writesEnabled:false,allowedWriteFields:[],writableCandidates:[{key:'Service_Request',label:'Service request'}]};");
 f.context.fillSourceWritePolicy();f.context.renderDataConnectionState();
 assert.equal(f.node('#data-source-writes-form').hidden,false);assert.equal(f.node('#data-source-writes-enabled').checked,false);
 f.node('#data-source-writes-enabled').checked=true;f.node('#data-source-write-fields').value='Service_Request';
 assert.equal(f.context.sourceFieldWritable('Service_Request'),false,'unsaved form grants no permission');
 await f.node('#data-source-writes-form').emit('submit');
 assert.equal(request.path,'/api/lines/b/connection/writes');assert.equal(request.body.enabled,true);assert.deepEqual([...request.body.allowedFields],['Service_Request']);
 assert.equal(f.context.sourceFieldWritable('Service_Request'),true);assert.equal(f.context.sourceFieldWritable('Mobile'),false);
 f.context.currentId='a';f.context.resetDataConnection();assert.equal(f.node('#data-source-writes-form').hidden,true);assert.equal(f.node('#data-source-write-fields').value,'');assert.equal(f.context.sourceFieldWritable('Service_Request'),false);
});

test('unsupported or disconnected sources cannot expose the CRM write-policy controls',()=>{
 const f=fixture();f.context.currentId='b';f.set("dataConnectionLine='b';dataConnection={configured:true,connected:true,writeSupported:false};");f.context.renderDataConnectionState();assert.equal(f.node('#data-source-writes-form').hidden,true);
 f.set('dataConnection.writeSupported=true;dataConnection.connected=false;');f.context.renderDataConnectionState();assert.equal(f.node('#data-source-writes-save').disabled,true);assert.equal(f.context.sourceFieldWritable('Service_Request'),false);
});
