import { createHash } from 'node:crypto';
import { inflateRawSync, crc32 } from 'node:zlib';
import { AppError } from '../validation.mjs';
import { parseCustomerImport } from '../customers.mjs';

const fail=(status,message)=>{throw new AppError(status,message);};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text=(value,max=1000)=>typeof value==='string' && value.length<=max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const fieldName=value=>text(value,80) && value.trim()===value && !!value && !['__proto__','prototype','constructor'].includes(value);
const columnName=index=>index<26 ? String.fromCharCode(65+index) : 'A'+String.fromCharCode(65+index-26);
const SAFE_NOTICE='Google Sheets has no atomic compare-and-set here. A concurrent spreadsheet edit can race this update. Keep automated updates off for sheets edited concurrently.';

export function createSheetsConnector({credentials={},config={},fetchImpl=fetch}={}) {
  const {spreadsheetId,sheetName,referenceColumn}=config;
  if(!text(spreadsheetId,200) || !/^[a-zA-Z0-9_-]{10,200}$/.test(spreadsheetId) || !text(sheetName,100) || !sheetName.trim() || !fieldName(referenceColumn)) fail(400,'Choose a spreadsheet ID, worksheet name and customer reference column.');
  const writable=config.writableFields ?? [];
  if(!Array.isArray(writable) || writable.length>20 || new Set(writable).size!==writable.length || writable.some(name=>!fieldName(name) || name===referenceColumn)) fail(400,'Choose up to 20 distinct writable columns; the customer reference cannot be changed.');
  if(config.headerVersion!==undefined && !/^[a-f0-9]{64}$/.test(config.headerVersion)) fail(400,'Inspect the worksheet before saving its column version.');
  if(!['clientId','clientSecret','refreshToken'].every(key=>text(credentials[key],8192) && credentials[key])) fail(400,'Configure separate Google Sheets OAuth credentials. Calendar consent does not grant spreadsheet access.');
  const sheetRange=`'${sheetName.replaceAll("'","''")}'`,base=`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}`;
  let accessToken='',tokenUntil=0,tokenRequest,observedHeaderVersion=config.headerVersion || '';
  async function jsonRequest(url,init={}) {
    let response;
    try {response=await fetchImpl(url,{...init,redirect:'error',signal:AbortSignal.timeout(10000)});} catch {fail(502,'Google Sheets could not be reached. No success has been confirmed.');}
    if(!response.ok) {
      if(response.status===401 || response.status===403) fail(403,'Google Sheets access was denied. Check consent and worksheet sharing.');
      if(response.status===404) fail(404,'The connected spreadsheet was not found.');
      if(response.status===429) fail(429,'Google Sheets is rate limiting requests. Try again later.');
      fail(502,'Google Sheets rejected the request. No success has been confirmed.');
    }
    const chunks=[];let size=0;
    try {
      for await(const chunk of response.body) {size+=chunk.length;if(size>8*1024*1024) {await response.body?.cancel().catch(()=>{});fail(413,'Spreadsheet response is too large for this prototype.');}chunks.push(chunk);}
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch(error) {if(error instanceof AppError)throw error;fail(502,'Google Sheets returned an unreadable response.');}
  }
  async function token() {
    if(accessToken && tokenUntil>Date.now())return accessToken;
    if(!tokenRequest)tokenRequest=(async()=>{
      const data=await jsonRequest('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:credentials.clientId,client_secret:credentials.clientSecret,refresh_token:credentials.refreshToken,grant_type:'refresh_token'})});
      if(!text(data.access_token,8192) || !data.access_token || typeof data.expires_in!=='number' || data.expires_in<=0)fail(502,'Google Sheets could not refresh access. Reconnect its OAuth account.');
      accessToken=data.access_token;tokenUntil=Date.now()+Math.max(0,Math.min(data.expires_in,3600)-60)*1000;return accessToken;
    })().finally(()=>{tokenRequest=null;});
    return tokenRequest;
  }
  async function request(url,init={}) {return jsonRequest(url,{...init,headers:{Authorization:`Bearer ${await token()}`,'Content-Type':'application/json',...init.headers}});}
  async function snapshot() {
    const params=new URLSearchParams({ranges:`${sheetRange}!A1:AE2002`,fields:'sheets(properties(title),data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue,formattedValue))))'});
    const result=await request(`${base}?${params}`),sheet=result.sheets?.find(s=>s.properties?.title===sheetName);
    if(!sheet || !Array.isArray(sheet.data) || sheet.data.length!==1)fail(400,'The selected worksheet could not be read. Use a single worksheet with headers in row 1.');
    const grid=sheet.data[0];if((grid.startRow || 0)!==0 || (grid.startColumn || 0)!==0 || !Array.isArray(grid.rowData))fail(400,'The worksheet must start with headers in row 1.');
    const rows=grid.rowData.map(row=>row.values || []);
    while(rows.length && !rows.at(-1).some(cell=>Object.keys(cell.effectiveValue || cell.userEnteredValue || {}).length)) rows.pop();
    if(rows.length>2001 || rows.some(row=>row.length>30 && row.slice(30).some(cell=>Object.keys(cell.effectiveValue || cell.userEnteredValue || {}).length)))fail(400,'Use at most 2,000 customer rows and 30 columns in this prototype worksheet.');
    const headerCells=rows.shift() || [];
    while(headerCells.length && !Object.keys(headerCells.at(-1).effectiveValue || headerCells.at(-1).userEnteredValue || {}).length)headerCells.pop();
    const headers=headerCells.map(cell=>cell.userEnteredValue?.stringValue ?? cell.effectiveValue?.stringValue);
    if(!headers.length || headers.length>30 || headers.some(name=>!fieldName(name)) || new Set(headers).size!==headers.length || headerCells.some(cell=>cell.userEnteredValue?.formulaValue))fail(400,'Use unique plain-text headers; formulas and blank header cells are not supported.');
    if(!headers.includes(referenceColumn) || writable.some(name=>!headers.includes(name)))fail(409,'A configured reference or writable column is missing. Review the worksheet mapping.');
    const headerVersion=hash(headers);
    if(observedHeaderVersion && observedHeaderVersion!==headerVersion)fail(409,'Worksheet columns changed. Inspect and review the mapping before continuing.');
    observedHeaderVersion=headerVersion;
    const ids=new Set(),formulaColumns=new Set(),records=[];
    for(const [index,cells] of rows.entries()) {
      if(!cells.some(cell=>Object.keys(cell.effectiveValue || cell.userEnteredValue || {}).length))continue;
      if(cells.slice(headers.length).some(cell=>Object.keys(cell.effectiveValue || cell.userEnteredValue || {}).length))fail(400,'Data exists outside the named columns. Add headers before connecting.');
      const formulas=[];
      const fields=Object.fromEntries(headers.map((header,i)=>{
        const cell=cells[i] || {},value=cell.effectiveValue || cell.userEnteredValue || {};
        if(value.errorValue)fail(400,'The worksheet contains a calculation error. Correct it before connecting.');
        if(cell.userEnteredValue?.formulaValue){formulas.push(header);formulaColumns.add(header);}
        const raw=value.stringValue ?? value.numberValue ?? value.boolValue ?? '';
        if(!['string','number','boolean'].includes(typeof raw) || !text(String(raw)))fail(400,'Worksheet values must be plain text, numbers or booleans up to 1,000 characters.');
        return [header,String(raw)];
      }));
      const id=fields[referenceColumn];
      if(!text(id,100) || !id.trim() || id!==id.trim() || formulas.includes(referenceColumn) || !cells[headers.indexOf(referenceColumn)]?.userEnteredValue?.stringValue)fail(400,'Customer references must be non-empty plain-text cells, not formulas or numeric cells.');
      if(ids.has(id))fail(409,'Duplicate customer references were found. No record can be selected safely.');ids.add(id);
      records.push({id,fields,version:hash([headerVersion,id,fields,formulas]),row:index+2,formulas});
    }
    return {headers,headerVersion,records,formulaColumns};
  }
  const publicRecord=({id,fields,version})=>({id,fields,version});
  async function read(id) {
    if(!text(id,100) || !id)fail(400,'Choose a valid customer reference.');
    const record=(await snapshot()).records.find(row=>row.id===id);if(!record)fail(404,'Customer record not found in the connected worksheet.');return publicRecord(record);
  }
  return {
    async inspect(){const data=await snapshot();return {fields:data.headers.map(key=>({key,label:key,type:'text',writable:key!==referenceColumn && writable.includes(key) && !data.formulaColumns.has(key)})),headerVersion:data.headerVersion,recordCount:data.records.length,conditionalUpdates:false,writeNotice:SAFE_NOTICE};},
    async list({cursor,limit=100}={}) {
      if(!Number.isInteger(limit) || limit<1 || limit>500)fail(400,'Read 1–500 customer records per page.');
      const data=await snapshot();let offset=0;
      if(cursor!==undefined && cursor!==null && cursor!=='') {
        if(typeof cursor!=='string' || cursor.length>200)fail(400,'Invalid spreadsheet page cursor.');
        let value;try{value=JSON.parse(Buffer.from(cursor,'base64url').toString());}catch{fail(400,'Invalid spreadsheet page cursor.');}
        if(!Number.isInteger(value.offset) || value.offset<0 || value.offset>data.records.length || value.version!==hash(data.records.map(publicRecord)))fail(409,'The worksheet changed during paging. Restart the import preview.');offset=value.offset;
      }
      const end=Math.min(offset+limit,data.records.length);
      return {records:data.records.slice(offset,end).map(publicRecord),nextCursor:end<data.records.length ? Buffer.from(JSON.stringify({offset:end,version:hash(data.records.map(publicRecord))})).toString('base64url') : null};
    },
    read,
    async update(id,{changes,expectedVersion}={}) {
      if(config.allowNonAtomicUpdates!==true)fail(403,'Google Sheets updates are disabled. Review the concurrent-edit limitation before enabling them.');
      if(!text(id,100) || !id || !changes || typeof changes!=='object' || Array.isArray(changes) || Object.keys(changes).length<1 || Object.keys(changes).length>20 || Object.entries(changes).some(([key,value])=>!writable.includes(key) || key===referenceColumn || !text(value)))fail(400,'Update only explicitly permitted text fields; customer references are immutable.');
      if(typeof expectedVersion!=='string' || !/^[a-f0-9]{64}$/.test(expectedVersion))fail(409,'Read the current customer record before updating it.');
      const data=await snapshot(),record=data.records.find(row=>row.id===id);
      if(!record)fail(404,'Customer record not found in the connected worksheet.');
      if(record.version!==expectedVersion)fail(409,'The customer record changed. Read it again before updating.');
      if(Object.keys(changes).some(key=>record.formulas.includes(key)))fail(403,'Formula cells cannot be overwritten by this connector.');
      // shortcut: Sheets offers no conditional cell write; use a transactional service before enabling concurrent autonomous edits.
      await request(`${base}/values:batchUpdate`,{method:'POST',body:JSON.stringify({valueInputOption:'RAW',data:Object.entries(changes).map(([key,value])=>({range:`${sheetRange}!${columnName(data.headers.indexOf(key))}${record.row}`,values:[[value]]}))})});
      const saved=await read(id);
      if(Object.entries(changes).some(([key,value])=>saved.fields[key]!==value))fail(409,'The update could not be verified. Review the worksheet; do not retry automatically.');
      return {...saved,writeNotice:SAFE_NOTICE};
    }
  };
}

// Bound decompression before the workbook library reads any ZIP members.
function checkWorkbookArchive(input) {
  if(!Buffer.isBuffer(input) || !input.length || input.length>2*1024*1024)fail(400,'Upload an .xlsx workbook up to 2 MB.');
  let end=-1;
  for(let i=input.length-22;i>=Math.max(0,input.length-65557);i--) if(input.readUInt32LE(i)===0x06054b50){end=i;break;}
  if(end<0 || input.readUInt16LE(end+4)!==0 || input.readUInt16LE(end+6)!==0 || input.readUInt16LE(end+8)!==input.readUInt16LE(end+10) || end+22+input.readUInt16LE(end+20)!==input.length)fail(400,'Use a regular unencrypted .xlsx workbook.');
  const count=input.readUInt16LE(end+10),size=input.readUInt32LE(end+12),offset=input.readUInt32LE(end+16);
  if(!count || count>200 || offset+size!==end)fail(400,'This workbook archive is unsupported or too complex.');
  const names=new Set(),localRanges=[];let position=offset,total=0;
  for(let index=0;index<count;index++) {
    if(position+46>end || input.readUInt32LE(position)!==0x02014b50)fail(400,'Invalid workbook ZIP directory.');
    const checksum=input.readUInt32LE(position+16),flags=input.readUInt16LE(position+8),method=input.readUInt16LE(position+10),compressed=input.readUInt32LE(position+20),expanded=input.readUInt32LE(position+24),nameLength=input.readUInt16LE(position+28),extra=input.readUInt16LE(position+30),comment=input.readUInt16LE(position+32),local=input.readUInt32LE(position+42);
    if(position+46+nameLength+extra+comment>end || flags&1 || ![0,8].includes(method) || expanded>4*1024*1024 || (total+=expanded)>8*1024*1024 || compressed>input.length || local+30>offset || input.readUInt32LE(local)!==0x04034b50)fail(400,'Workbook compression or size is unsupported.');
    const name=input.subarray(position+46,position+46+nameLength).toString('utf8');
    if(!name || names.has(name) || name.includes('..') || name.includes('\\') || name.startsWith('/') || /(?:vbaProject|externalLinks|embeddings|activeX)/i.test(name))fail(400,'Macros, external links, embedded files and unsafe ZIP paths are not supported.');names.add(name);
    const localNameLength=input.readUInt16LE(local+26),localExtra=input.readUInt16LE(local+28),start=local+30+localNameLength+localExtra;
    if(input.readUInt16LE(local+6)!==flags || input.readUInt16LE(local+8)!==method || input.subarray(local+30,local+30+localNameLength).toString('utf8')!==name || start+compressed>offset)fail(400,'Invalid workbook ZIP entry.');
    let bytes;try{bytes=method===0 ? input.subarray(start,start+compressed) : inflateRawSync(input.subarray(start,start+compressed),{maxOutputLength:4*1024*1024});}catch{fail(400,'Workbook decompression failed or exceeded its limit.');}
    if(bytes.length!==expanded || crc32(bytes)!==checksum)fail(400,'Invalid workbook ZIP size or checksum.');
    let localEnd=start+compressed;
    if(flags&8) {
      if(localEnd+12>offset)fail(400,'Invalid workbook data descriptor.');
      const descriptor=localEnd+(input.readUInt32LE(localEnd)===0x08074b50 ? 4 : 0);
      if(descriptor+12>offset || input.readUInt32LE(descriptor)!==checksum || input.readUInt32LE(descriptor+4)!==compressed || input.readUInt32LE(descriptor+8)!==expanded)fail(400,'Invalid workbook data descriptor.');
      localEnd=descriptor+12;
    } else if(input.readUInt32LE(local+14)!==checksum || input.readUInt32LE(local+18)!==compressed || input.readUInt32LE(local+22)!==expanded)fail(400,'Workbook ZIP headers disagree.');
    localRanges.push([local,localEnd]);
    if(/\.xml$|\.rels$/i.test(name)) {
      const xml=bytes.toString('utf8');
      if(xml.includes('\0') || /encoding\s*=\s*["'](?!UTF-8["']|utf-8["'])/i.test(xml))fail(400,'Use UTF-8 workbook XML.');
      if(/<!DOCTYPE|<!ENTITY|TargetMode\s*=|macroEnabled|<(?:[\w.-]+:)?f(?:\s|>|\/)/i.test(xml))fail(400,'Remove formulas and external links; upload a values-only workbook.');
      if(/^xl\/worksheets\/[^/]+\.xml$/.test(name)) {
        for(const match of xml.matchAll(/<(?:[\w.-]+:)?(?:c|row|dimension)\b[^>]*>/g)) {
          const tag=match[0],coordinate=/\b(?:r|ref)\s*=\s*["']([^"']+)["']/.exec(tag)?.[1];
          if(!coordinate)continue;
          if(/<(?:[\w.-]+:)?row\b/.test(tag)) {
            if(!/^[1-9][0-9]{0,2}$/.test(coordinate) || Number(coordinate)>501)fail(400,'Keep worksheet data within its first 501 rows.');
          } else for(const point of coordinate.split(':')) {
            const cell=/^([A-Z]{1,2})([1-9][0-9]{0,2})$/.exec(point);
            if(!cell || Number(cell[2])>501 || (cell[1].length===2 && (cell[1][0]!=='A' || cell[1][1]>'D')))fail(400,'Keep worksheet data within columns A–AD and rows 1–501.');
          }
        }
      }
    }
    position+=46+nameLength+extra+comment;
  }
  localRanges.sort((a,b)=>a[0]-b[0]);
  if(localRanges[0]?.[0]!==0 || localRanges.at(-1)?.[1]!==offset || localRanges.some((range,index)=>index && localRanges[index-1][1]!==range[0]))fail(400,'Workbook contains unlisted or overlapping ZIP entries.');
  if(position!==end || !names.has('[Content_Types].xml') || !names.has('xl/workbook.xml'))fail(400,'Upload a valid .xlsx workbook.');
}

export async function parseExcelImport(buffer,{sheetName}={}) {
  checkWorkbookArchive(buffer);
  if(!text(sheetName,100) || !sheetName.trim())fail(400,'Choose the exact worksheet name to import.');
  let rows;
  try {
    const {readSheet}=await import('read-excel-file/node');
    rows=await readSheet(buffer,sheetName);
  } catch(error) {if(error instanceof AppError)throw error;fail(400,'Could not read that worksheet. Use a values-only .xlsx file with the exact sheet name.');}
  if(!Array.isArray(rows) || rows.length<2 || rows.length>501)fail(400,'Import a header row and 1–500 customer rows per workbook.');
  const columns=rows.shift();
  if(!columns.length || columns.length>30 || columns.some(name=>!fieldName(name)) || new Set(columns).size!==columns.length)fail(400,'Use up to 30 unique plain-text column headers.');
  const objects=rows.map(row=>{
    if(row.length>columns.length)fail(400,'Some workbook values do not have column headers.');
    return Object.fromEntries(columns.map((key,i)=>{
      let value=row[i] ?? '';if(value instanceof Date)value=value.toISOString();
      if(!['string','number','boolean'].includes(typeof value))fail(400,'Workbook values must be text, numbers, dates or booleans.');
      return [key,String(value)];
    }));
  });
  return {columns,rows:parseCustomerImport('json',JSON.stringify(objects),{maxBytes:2*1024*1024})};
}
