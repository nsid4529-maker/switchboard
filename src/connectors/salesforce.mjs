import {AppError} from '../validation.mjs';
import {CrmWriteError} from './crm.mjs';

const api='/services/data/v64.0';
const fail=(status,message)=>{throw new AppError(status,message);};
const token=value=>typeof value==='string' && value.length>0 && value.length<=8192 && !/[\s\u0000-\u001f\u007f]/.test(value);
const field=value=>typeof value==='string' && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(value) && !['constructor','prototype'].includes(value);
const id=value=>typeof value==='string' && /^003[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(value);
const types=new Set(['string','textarea','email','phone','url','boolean','int','double','currency','percent','date','datetime','picklist','multipicklist','combobox']);
const malformed=()=>fail(502,'Salesforce returned an unsupported response. No customer result was confirmed.');

function origin(value,environment){
 let url;try{url=new URL(value);}catch{fail(400,'Enter the Salesforce My Domain HTTPS origin.');}
 const host=environment==='sandbox' ? /^[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?\.sandbox\.my\.salesforce\.com$/ : /^[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?\.my\.salesforce\.com$/;
 if(url.protocol!=='https:' || url.username || url.password || url.port || url.pathname!=='/' || url.search || url.hash || !host.test(url.hostname))fail(400,'Use the exact Salesforce My Domain origin for the selected environment, without a path, port or credentials.');
 return url.origin;
}

// Contact timestamp preconditions are officially weak validation; strong ETags are Account-only.
export function createSalesforceConnector({credentials={},config={},fetchImpl=fetch,onRefreshToken,now=Date.now}={}){
 const environment=config.environment??'production';if(!['production','sandbox'].includes(environment))fail(400,'Choose Salesforce production or sandbox.');
 const base=origin(config.instanceUrl,environment),fields=config.fields??['FirstName','LastName','Email','MobilePhone'];
 if(!['clientId','clientSecret','refreshToken'].every(key=>token(credentials[key])))fail(400,'Supply the Salesforce client ID, client secret and refresh token.');
 if(!Array.isArray(fields) || !fields.length || fields.length>20 || !fields.every(field) || new Set(fields).size!==fields.length)fail(400,'Select 1–20 distinct Salesforce Contact field API names.');
 if(config.writableFields?.length || config.allowNonAtomicUpdates===true)fail(403,'The Salesforce Contact connector is read-only.');
 const names=[...new Set(['Id','SystemModstamp',...fields])].join(',');
 let refreshToken=credentials.refreshToken,access=null,refreshing=null;
 async function json(url,init={}){
  let response;try{response=await fetchImpl(url,{...init,redirect:'error',signal:AbortSignal.timeout(12000)});}catch{fail(502,'Salesforce could not be reached. No cached customer answer is available.');}
  if(!response.ok){
   await response.body?.cancel();
   if([401,403].includes(response.status)){access=null;fail(503,'Salesforce authentication or permissions were rejected. Review the connection.');}
   if(response.status===404)fail(404,'Salesforce Contact not found or no longer accessible.');
   if(response.status===429)fail(429,'Salesforce is rate limiting requests. Try again later.');
   if([409,412].includes(response.status))fail(409,'Salesforce data changed. Read it again before proceeding.');
   fail(response.status<500 ? 400 : 502,'Salesforce rejected this request. Check the connection and selected fields.');
  }
  const chunks=[];let size=0;
  try{for await(const chunk of response.body){size+=chunk.length;if(size>6*1024*1024)fail(502,'Salesforce response exceeds the prototype limit. Select fewer fields.');chunks.push(chunk);}return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
  catch(error){if(error instanceof AppError)throw error;malformed();}
 }
 async function auth(){
  if(access?.until>now())return access.value;
  if(!refreshing)refreshing=(async()=>{
   const result=await json(base+'/services/oauth2/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',client_id:credentials.clientId,client_secret:credentials.clientSecret,refresh_token:refreshToken})});
   let returnedOrigin;try{returnedOrigin=origin(result?.instance_url,environment);}catch{fail(503,'Salesforce returned an unexpected organisation origin. Credentials were not sent to it.');}
   if(returnedOrigin!==base || !token(result.access_token) || result.token_type!=='Bearer')fail(503,'Salesforce did not authorise the configured organisation.');
   if(result.refresh_token!==undefined && result.refresh_token!==refreshToken){
    if(!token(result.refresh_token) || typeof onRefreshToken!=='function')fail(503,'Salesforce rotated its refresh token but secure persistence is unavailable. Reauthorise the connection.');
    try{await onRefreshToken(result.refresh_token);}catch{fail(503,'The rotated Salesforce credential could not be saved securely. Reauthorise before retrying.');}
    refreshToken=result.refresh_token;
   }
   // Salesforce session policy controls the actual lifetime; a short cache avoids assuming an undocumented expiry.
   access={value:result.access_token,until:now()+300000};return access.value;
  })().finally(()=>{refreshing=null;});
  return refreshing;
 }
 const request=async path=>json(base+path,{headers:{Authorization:`Bearer ${await auth()}`}});
 function project(row){
  if(!row || !id(row.Id) || typeof row.SystemModstamp!=='string' || !Number.isFinite(Date.parse(row.SystemModstamp)) || row.IsDeleted===true)malformed();
  const values={};for(const key of fields){
   if(!Object.hasOwn(row,key))fail(409,'A selected Salesforce field is missing. Review access and mapping.');
   const value=row[key]??'';
   if(!['string','number','boolean'].includes(typeof value) || (typeof value==='number' && !Number.isFinite(value)) || String(value).length>1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(String(value)))fail(400,'A Salesforce field is not supported plain data or exceeds 1,000 characters. No value was truncated.');
   values[key]=String(value);
  }
  return {id:row.Id,fields:values,version:row.SystemModstamp};
 }
 return {
  async inspect(){
   const result=await request(api+'/sobjects/Contact/describe');
   if(result?.name!=='Contact' || result.queryable!==true || !Array.isArray(result.fields) || result.fields.length>5000)fail(403,'Salesforce Contact read access is unavailable. Review the integration user permissions.');
   const available=result.fields.filter(item=>field(item.name) && types.has(item.type) && item.deprecatedAndHidden!==true && item.encrypted!==true);
   if(fields.some(key=>!available.some(item=>item.name===key)))fail(400,'A selected Salesforce field is unavailable, encrypted or unsupported. Review the mapping.');
   return {provider:'salesforce',object:'Contact',conditionalUpdates:false,autoWriteSupported:false,strongVersionMatch:false,updateCondition:'none',fields:available.map(item=>({key:item.name,label:String(item.label||item.name).slice(0,200),type:item.type,writable:false})),notice:'Salesforce Contact reads only. If-Unmodified-Since is weak timestamp validation; collision-free Contact write protection is not implemented. No record creation, update or deletion is enabled.'};
  },
  async read(recordId){
   if(!id(recordId))fail(400,'Choose a valid Salesforce Contact ID.');
   const record=project(await request(api+'/sobjects/Contact/'+recordId+'?'+new URLSearchParams({fields:names})));
   if(record.id!==recordId)malformed();return record;
  },
  async list({cursor,limit=100}={}){
   if(!Number.isInteger(limit) || limit<1 || limit>100 || (cursor!=null && !id(cursor)))fail(400,'Use a valid Contact cursor and a page size from 1 to 100.');
   const query=`SELECT ${names} FROM Contact${cursor ? ` WHERE Id > '${cursor}'` : ''} ORDER BY Id ASC LIMIT ${limit+1}`;
   let path=api+'/query?'+new URLSearchParams({q:query}),records=[],expected,done=false;const seen=new Set();
   // Query results can be smaller than the requested batch. Follow only same-version, relative Salesforce locators.
   for(let page=0;page<20;page++){
    const result=await request(path);
    if(!Array.isArray(result?.records) || typeof result.done!=='boolean' || !Number.isInteger(result.totalSize) || result.totalSize<0 || result.totalSize>limit+1)malformed();
    if(expected!==undefined && expected!==result.totalSize)malformed();expected=result.totalSize;
    records.push(...result.records.map(project));if(records.length>limit+1)malformed();
    if(result.done){done=true;break;}
    const next=result.nextRecordsUrl;
    if(typeof next!=='string' || !/^\/services\/data\/v64\.0\/query\/[A-Za-z0-9_-]{1,200}$/.test(next) || seen.has(next))malformed();
    seen.add(next);path=next;
   }
   if(!done || records.length!==expected || new Set(records.map(record=>record.id)).size!==records.length || records.some(record=>record.id===cursor))malformed();
   return {records:records.slice(0,limit),nextCursor:records.length>limit ? records[limit-1].id : null};
  },
  async update(){throw new CrmWriteError(403,'Salesforce Contact writes are not enabled. No external record was changed.','rejected');}
 };
}
