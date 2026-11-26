import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, crc32 } from 'node:zlib';
import { createSheetsConnector, parseExcelImport } from '../src/connectors/spreadsheets.mjs';

const credentials={clientId:'test-client',clientSecret:'private-test-secret',refreshToken:'private-test-refresh'};
const config={spreadsheetId:'fictional_sheet_123',sheetName:"Client's records",referenceColumn:'Reference',writableFields:['Preference']};
const cell=value=>({userEnteredValue:{stringValue:value},effectiveValue:{stringValue:value}});
function fixture(changes={}) {
  let rows=[['Reference','Mobile','Name','Preference'].map(cell),['A-001','+447700900001','Alex Example','Morning'].map(cell),['A-002','+447700900002','Casey Example','Afternoon'].map(cell)],tokenCalls=0;
  const requests=[];
  const fetchImpl=async(url,init)=>{
    requests.push({url:String(url),init});
    if(String(url)==='https://oauth2.googleapis.com/token') {tokenCalls++;return new Response(JSON.stringify({access_token:'scoped-test-access',expires_in:3600}));}
    if(init.method==='POST') {
      const body=JSON.parse(init.body);assert.equal(body.valueInputOption,'RAW');
      for(const edit of body.data) {const match=/!([A-Z]+)(\d+)$/.exec(edit.range);assert.ok(match);const index=match[1].charCodeAt(0)-65;rows[Number(match[2])-1][index]=cell(edit.values[0][0]);}
      return new Response(JSON.stringify({totalUpdatedCells:body.data.length}));
    }
    return new Response(JSON.stringify({sheets:[{properties:{title:config.sheetName},data:[{rowData:rows.map(values=>({values}))}]}]}));
  };
  return {connector:createSheetsConnector({credentials,config:{...config,...changes},fetchImpl}),fetchImpl,requests,getRows:()=>rows,setRows:value=>{rows=value;},tokens:()=>tokenCalls};
}

test('Sheets inspects headers and lists stable record IDs with bounded, snapshot-bound pagination',async()=>{
 const f=fixture(),info=await f.connector.inspect();assert.equal(info.recordCount,2);assert.equal(info.conditionalUpdates,false);assert.equal(info.fields.find(x=>x.key==='Reference').writable,false);assert.equal(info.fields.find(x=>x.key==='Preference').writable,true);
 const first=await f.connector.list({limit:1});assert.equal(first.records[0].id,'A-001');assert.equal(first.records[0].fields.Mobile,'+447700900001');assert.ok(first.nextCursor);
 const second=await f.connector.list({limit:1,cursor:first.nextCursor});assert.equal(second.records[0].id,'A-002');assert.equal(second.nextCursor,null);assert.equal(f.tokens(),1);
 const read=await f.connector.read('A-001');assert.equal(read.version,first.records[0].version);assert.ok(!JSON.stringify(read).includes('private-test'));
 assert.ok(f.requests.every(r=>r.init.redirect==='error' && r.init.signal instanceof AbortSignal));
 assert.ok(f.requests.filter(r=>!r.url.includes('oauth2')).every(r=>new URL(r.url).hostname==='sheets.googleapis.com'));
 f.getRows()[1][2]=cell('Updated Alex');await assert.rejects(f.connector.list({cursor:first.nextCursor,limit:1}),e=>e.status===409);
});

test('Sheets rejects changed pinned headers, duplicate or formula references and out-of-bound pages',async()=>{
 const f=fixture(),info=await f.connector.inspect();
 const pinned=createSheetsConnector({credentials,config:{...config,headerVersion:info.headerVersion},fetchImpl:f.fetchImpl});
 f.getRows()[0][2]=cell('Renamed');await assert.rejects(pinned.read('A-001'),e=>e.status===409);
 f.getRows()[0][2]=cell('Name');f.getRows()[2][0]=cell('A-001');await assert.rejects(f.connector.list(),e=>e.status===409);
 f.getRows()[2][0]=cell('A-002');f.getRows()[1][0]={userEnteredValue:{formulaValue:'="A-001"'},effectiveValue:{stringValue:'A-001'}};await assert.rejects(f.connector.list(),e=>e.status===400);
 await assert.rejects(f.connector.list({limit:501}),e=>e.status===400);
 assert.throws(()=>createSheetsConnector({credentials,config:{...config,spreadsheetId:'https://evil.example'}}),e=>e.status===400);
 assert.throws(()=>createSheetsConnector({credentials,config:{...config,writableFields:['Reference']}}),e=>e.status===400);
});

test('Sheets writes are explicit opt-in, version-checked, field-limited and RAW, never formula overwrites',async()=>{
 const readOnly=fixture();await assert.rejects(readOnly.connector.update('A-001',{changes:{Preference:'Evening'}}),e=>e.status===403);assert.equal(readOnly.requests.length,0);
 const f=fixture({allowNonAtomicUpdates:true}),record=await f.connector.read('A-001');
 await assert.rejects(f.connector.update('A-001',{changes:{Name:'Changed'},expectedVersion:record.version}),e=>e.status===400);
 await assert.rejects(f.connector.update('A-001',{changes:{Preference:'Changed'}}),e=>e.status===409);
 f.getRows()[1][3]=cell('Changed elsewhere');await assert.rejects(f.connector.update('A-001',{changes:{Preference:'Evening'},expectedVersion:record.version}),e=>e.status===409);
 f.getRows()[1][3]={userEnteredValue:{formulaValue:'="Morning"'},effectiveValue:{stringValue:'Morning'}};
 const formula=await f.connector.read('A-001');await assert.rejects(f.connector.update('A-001',{changes:{Preference:'Evening'},expectedVersion:formula.version}),e=>e.status===403);
 f.getRows()[1][3]=cell('Morning');const current=await f.connector.read('A-001');
 const saved=await f.connector.update('A-001',{changes:{Preference:'=not-a-formula'},expectedVersion:current.version});assert.equal(saved.fields.Preference,'=not-a-formula');assert.match(saved.writeNotice,/no atomic/);
 const write=f.requests.find(r=>r.init.method==='POST' && r.url.includes('batchUpdate'));assert.deepEqual(JSON.parse(write.init.body),{valueInputOption:'RAW',data:[{range:"'Client''s records'!D2",values:[['=not-a-formula']]}]});assert.equal((await f.connector.read('A-002')).fields.Preference,'Afternoon');
});

test('Sheets sanitises provider failures, never follows redirects, and bounds response bytes',async()=>{
 for(const [status,expected] of [[401,403],[403,403],[404,404],[429,429],[500,502]]) {
  const connector=createSheetsConnector({credentials,config,fetchImpl:async()=>new Response('private-test-secret',{status})});
  await assert.rejects(connector.inspect(),e=>e.status===expected && !e.message.includes('private-test'));
 }
 const huge=createSheetsConnector({credentials,config,fetchImpl:async()=>new Response('x'.repeat(8*1024*1024+1))});await assert.rejects(huge.inspect(),e=>e.status===413);
 const offline=createSheetsConnector({credentials,config,fetchImpl:async()=>{throw new Error('private-test-secret');}});await assert.rejects(offline.inspect(),e=>e.status===502 && !e.message.includes('private-test'));
});

function zip(files) {
 const locals=[],central=[];let offset=0;
 for(const [name,text] of Object.entries(files)) {
  const filename=Buffer.from(name),raw=Buffer.from(text),packed=deflateRawSync(raw),checksum=crc32(raw),local=Buffer.alloc(30),entry=Buffer.alloc(46);
  local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);local.writeUInt16LE(8,8);local.writeUInt32LE(checksum,14);local.writeUInt32LE(packed.length,18);local.writeUInt32LE(raw.length,22);local.writeUInt16LE(filename.length,26);
  entry.writeUInt32LE(0x02014b50,0);entry.writeUInt16LE(20,4);entry.writeUInt16LE(20,6);entry.writeUInt16LE(8,10);entry.writeUInt32LE(checksum,16);entry.writeUInt32LE(packed.length,20);entry.writeUInt32LE(raw.length,24);entry.writeUInt16LE(filename.length,28);entry.writeUInt32LE(offset,42);
  locals.push(local,filename,packed);central.push(entry,filename);offset+=local.length+filename.length+packed.length;
 }
 const directory=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(Object.keys(files).length,8);end.writeUInt16LE(Object.keys(files).length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...locals,directory,end]);
}
const xml=value=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
function workbook({formula=false,external=false,rows=[['Reference','Mobile','Preference'],['001','+447700900001','Morning']]}={}) {
 const sheet=`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((row,r)=>`<row r="${r+1}">${row.map((value,c)=>`<c r="${String.fromCharCode(65+c)}${r+1}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`).join('')}${formula&&r===1?'<c r="D2"><f>1+1</f><v>2</v></c>':''}</row>`).join('')}</sheetData></worksheet>`;
 return {'[Content_Types].xml':'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
 '_rels/.rels':'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
 'xl/workbook.xml':'<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Customers" sheetId="1" r:id="rId1"/></sheets></workbook>',
 'xl/_rels/workbook.xml.rels':`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>${external?'<Relationship Id="external" TargetMode="External" Target="https://example.invalid"/>':''}</Relationships>`,
 'xl/worksheets/sheet1.xml':sheet};
}

test('Excel reads an actual bounded XLSX workbook and preserves text IDs and international mobiles',async()=>{
 const result=await parseExcelImport(zip(workbook()),{sheetName:'Customers'});assert.deepEqual(result,{columns:['Reference','Mobile','Preference'],rows:[{Reference:'001',Mobile:'+447700900001',Preference:'Morning'}]});
 await assert.rejects(parseExcelImport(zip(workbook()),{}),e=>e.status===400 && /exact worksheet/.test(e.message));
 await assert.rejects(parseExcelImport(zip(workbook()),{sheetName:'Missing'}),e=>e.status===400);
});

test('Excel rejects formulas, macros, external links, duplicate headers and excessive rows before import',async()=>{
 for(const files of [workbook({formula:true}),workbook({external:true}),{...workbook(),'xl/vbaProject.bin':'macro'},workbook({rows:[['Reference','Reference'],['001','Morning']]}),workbook({rows:[['Reference'],...Array.from({length:501},(_,i)=>[String(i)])]})])await assert.rejects(parseExcelImport(zip(files),{sheetName:'Customers'}),e=>e.status===400);
 await assert.rejects(parseExcelImport(Buffer.alloc(2*1024*1024+1),{sheetName:'Customers'}),e=>e.status===400);
});

test('Excel ZIP preflight rejects oversized expansion, traversal, corruption and unlisted local entries',async()=>{
 for(const input of [zip({...workbook(),'../unsafe.xml':'bad'}),zip({...workbook(),'xl/oversize.xml':' '.repeat(4*1024*1024+1)}),Buffer.from('not an archive')])await assert.rejects(parseExcelImport(input,{sheetName:'Customers'}),e=>e.status===400);
 const sparse=workbook();sparse['xl/worksheets/sheet1.xml']=sparse['xl/worksheets/sheet1.xml'].replace('r="A2"','r="XFD1048576"');await assert.rejects(parseExcelImport(zip(sparse),{sheetName:'Customers'}),e=>e.status===400);
 const corrupt=zip(workbook());corrupt[35]^=1;await assert.rejects(parseExcelImport(corrupt,{sheetName:'Customers'}),e=>e.status===400);
 const overlap=zip(workbook());const central=overlap.readUInt32LE(overlap.length-6);overlap.writeUInt32LE(0,central+42+46+Buffer.byteLength('[Content_Types].xml'));await assert.rejects(parseExcelImport(overlap,{sheetName:'Customers'}),e=>e.status===400);
});
