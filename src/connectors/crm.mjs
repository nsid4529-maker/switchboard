import { AppError } from '../validation.mjs';

// The bridge must persist an unknown result and must never retry it automatically.
export class CrmWriteError extends AppError {
  constructor(status,message,writeOutcome) { super(status,message);this.name='CrmWriteError';this.writeOutcome=writeOutcome; }
}
function writeFailure(error,outcome) {
  if(error instanceof CrmWriteError)return error;
  return new CrmWriteError(error instanceof AppError ? error.status : 502,error instanceof AppError ? error.message : 'The CRM update could not be confirmed. Review the CRM before retrying.',outcome);
}


const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fieldName = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(value) && !['constructor','prototype'].includes(value);
const recordId = value => typeof value === 'string' && /^[0-9]{1,30}$/.test(value);
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\s\u0000-\u001f\u007f]/.test(value);
const version = value => typeof value === 'string' && value.length <= 80 && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value));
const fail = (status, message) => { throw new AppError(status, message); };
const missing = () => fail(404, 'CRM contact not found or no longer accessible.');
const conflict = () => fail(409, 'The CRM contact changed. Read it again and review the proposed changes.');
const malformed = () => fail(502, 'The CRM returned an unsupported response. No result has been confirmed.');

function fieldsConfig(config, defaults) {
  const fields=config.fields ?? defaults, writable=config.writableFields ?? [];
  if (!Array.isArray(fields) || !fields.length || fields.length>20 || !fields.every(fieldName) || new Set(fields).size!==fields.length || !Array.isArray(writable) || !writable.every(key=>fields.includes(key)) || new Set(writable).size!==writable.length) fail(400,'Select 1–20 unique CRM fields; writable fields must be selected fields.');
  return {fields:[...fields],writable:new Set(writable)};
}
function pageInput(cursor,limit,max) {
  if (!Number.isInteger(limit) || limit<1 || limit>max) fail(400,`Choose a CRM page size from 1 to ${max}.`);
  if (cursor!==undefined && cursor!==null && (typeof cursor!=='string' || !cursor || cursor.length>4096 || /[\u0000-\u001f\u007f]/.test(cursor))) fail(400,'Invalid CRM page cursor.');
}
async function responseJson(fetchImpl,url,init,label) {
  const writing=init.method && init.method!=='GET' && !url.endsWith('/oauth/v2/token');
  let response;
  try {response=await fetchImpl(url,{...init,redirect:'error',signal:AbortSignal.timeout(12000)});}
  catch {if(writing)throw new CrmWriteError(502,`${label} update could not be confirmed. Check the CRM before retrying.`,'unknown');fail(502,`${label} could not be reached. Try again shortly.`);}
  if (!response.ok) {
    await response.body?.cancel();
    if(writing) {
      if([409,412].includes(response.status))throw new CrmWriteError(409,'The CRM rejected the update because the record changed. Read it again and review the proposed changes.','rejected');
      if([401,403].includes(response.status))throw new CrmWriteError(503,`${label} rejected the update credentials or permissions. Review the connection.`,'rejected');
      if(response.status===404)throw new CrmWriteError(404,'CRM contact not found or no longer accessible.','rejected');
      if(response.status===429)throw new CrmWriteError(429,`${label} rejected the update because its rate limit was reached.`,'rejected');
      if(response.status>=500 || response.status===408)throw new CrmWriteError(502,`${label} update could not be confirmed. Check the CRM before retrying.`,'unknown');
      throw new CrmWriteError(400,`${label} rejected the update. Review the selected fields and values.`,'rejected');
    }
    if ([401,403].includes(response.status)) fail(503,`${label} credentials or permissions were rejected. Review the connection.`);
    if (response.status===404) missing();
    if ([409,412].includes(response.status)) conflict();
    if (response.status===429) fail(429,`${label} rate limit reached. Wait before retrying.`);
    fail(response.status<500 ? 400 : 502,writing ? `${label} update was not confirmed. Review the CRM before retrying.` : `${label} rejected this request. Check the field mapping and connection.`);
  }
  if(response.status===204) return null;
  const reader=response.body?.getReader();if(!reader) malformed();
  const chunks=[];let size=0;
  try {
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>6*1024*1024){await reader.cancel();fail(502,`${label} response is too large. Narrow the selected fields.`);}chunks.push(value);}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch(error) {if(error instanceof AppError)throw error;malformed();}
}
function project(id,values,updatedAt,fields) {
  if(!recordId(id) || !object(values) || !version(updatedAt)) malformed();
  const projected={};
  for(const key of fields) {
    const value=values[key];
    if(value===null || value===undefined){projected[key]='';continue;}
    if(!['string','number','boolean'].includes(typeof value) || (typeof value==='number' && !Number.isFinite(value))) fail(400,'A selected CRM field is not plain text, number or boolean. Choose a supported field.');
    if(String(value).length>1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(String(value))) fail(400,'A CRM field exceeds the 1,000 character customer-record limit. No value was truncated.');
    projected[key]=String(value);
  }
  return {id,fields:projected,version:updatedAt};
}
function validateChanges(changes,expectedVersion,metadata,writable) {
  if(!version(expectedVersion)) fail(400,'Supply the version from a fresh CRM read before updating.');
  if(!object(changes) || !Object.keys(changes).length || Object.keys(changes).length>20) fail(400,'Supply 1–20 reviewed field changes.');
  for(const [key,value] of Object.entries(changes)) {
    if(!writable.has(key) || !metadata.some(field=>field.key===key && field.writable)) fail(403,'This CRM field is not approved for updates.');
    if(typeof value!=='string' || value.length>1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail(400,'CRM changes must be text values of at most 1,000 characters.');
  }
}
function confirmed(result,changes) {
  if(Object.entries(changes).some(([key,value])=>result.fields[key]!==value)) fail(409,'The CRM did not retain every requested value. Review its current record before retrying.');
  return result;
}

export function createHubSpotConnector({credentials={},config={},fetchImpl=fetch}={}) {
  if(!token(credentials.accessToken)) fail(400,'Enter a HubSpot private-app access token on the server.');
  const {fields,writable}=fieldsConfig(config,['firstname','lastname','email','phone','mobilephone']);
  const headers={Authorization:`Bearer ${credentials.accessToken}`};
  const request=(path,init={})=>responseJson(fetchImpl,'https://api.hubapi.com'+path,{...init,headers:{...headers,...init.headers}},'HubSpot');
  const parse=row=>{if(!row || row.archived)missing();return project(row.id,row.properties,row.updatedAt,fields);};
  const read=async id=>{if(!recordId(id))fail(400,'Invalid HubSpot contact ID.');const row=await request(`/crm/v3/objects/contacts/${id}?${new URLSearchParams({properties:fields.join(','),archived:'false'})}`);if(row?.id!==id)malformed();return parse(row);};
  async function inspect() {
    const data=await request('/crm/v3/properties/contacts?archived=false');
    if(!Array.isArray(data?.results) || data.results.length>5000) malformed();
    const available=data.results.filter(p=>object(p) && fieldName(p.name) && ['string','number','bool','date','datetime','enumeration'].includes(p.type) && !p.hidden && !p.archived);
    if(fields.some(key=>!available.some(p=>p.name===key))) fail(400,'A selected HubSpot field is unavailable, hidden or unsupported. Review the mapping.');
    return {provider:'hubspot',object:'contacts',conditionalUpdates:false,autoWriteSupported:false,strongVersionMatch:false,updateCondition:'none',fields:available.map(p=>({key:p.name,label:String(p.label||p.name).slice(0,200),type:p.type,writable:writable.has(p.name) && p.modificationMetadata?.readOnlyValue===false && p.calculated!==true})),notice:'HubSpot changes use a fresh version check, but cannot atomically exclude another writer. Updates are off until explicitly enabled.'};
  }
  return {inspect,read,async list({cursor,limit=100}={}) {
    pageInput(cursor,limit,100);const query=new URLSearchParams({properties:fields.join(','),limit:String(limit),archived:'false'});if(cursor)query.set('after',cursor);
    const data=await request('/crm/v3/objects/contacts?'+query);if(!Array.isArray(data?.results) || data.results.length>limit)malformed();
    const next=data.paging?.next?.after;if(data.paging?.next && next===undefined)malformed();if(next!==undefined && (typeof next!=='string' || !next || next.length>4096 || next===cursor))malformed();
    return {records:data.results.map(parse),nextCursor:next??null};
  },async update(id,{changes,expectedVersion}={}) {
    if(config.allowNonAtomicUpdates!==true) fail(403,'HubSpot updates are off. An operator must explicitly accept its non-atomic update limitation.');
    const metadata=(await inspect()).fields;validateChanges(changes,expectedVersion,metadata,writable);
    const current=await read(id);if(current.version!==expectedVersion)conflict();
    // shortcut: HubSpot documents no conditional PATCH; explicit opt-in is required until a transactional integration exists.
    const result=await request(`/crm/v3/objects/contacts/${id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({properties:changes})});
    if(result?.id!==id || result.archived)malformed();
    return confirmed(await read(id),changes);
  }};
}

export const zohoRegions={us:['accounts.zoho.com','www.zohoapis.com'],eu:['accounts.zoho.eu','www.zohoapis.eu'],in:['accounts.zoho.in','www.zohoapis.in'],au:['accounts.zoho.com.au','www.zohoapis.com.au'],cn:['accounts.zoho.com.cn','www.zohoapis.com.cn'],jp:['accounts.zoho.jp','www.zohoapis.jp'],ca:['accounts.zohocloud.ca','www.zohoapis.ca']};
export function createZohoConnector({credentials={},config={},fetchImpl=fetch}={}) {
  const region=config.region??'eu';if(!Object.hasOwn(zohoRegions,region))fail(400,'Choose a supported Zoho data-centre region.');
  if(!['clientId','clientSecret','refreshToken'].every(key=>token(credentials[key])))fail(400,'Enter the Zoho client ID, client secret and refresh token on the server.');
  const {fields,writable}=fieldsConfig(config,['First_Name','Last_Name','Email','Phone','Mobile']);
  if(writable.has('Modified_Time') || writable.has('id'))fail(400,'CRM identity and version fields are read only.');
  const [accountsHost,apiHost]=zohoRegions[region],base=`https://${apiHost}`;let access=null,refreshing=null;
  async function accessToken() {
    if(access?.expires>Date.now()+30000)return access.value;
    if(!refreshing)refreshing=(async()=>{
      const data=await responseJson(fetchImpl,`https://${accountsHost}/oauth/v2/token`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:credentials.clientId,client_secret:credentials.clientSecret,refresh_token:credentials.refreshToken,grant_type:'refresh_token'})},'Zoho');
      if(!token(data?.access_token) || data.api_domain!==base || !Number.isFinite(data.expires_in) || data.expires_in<=0 || data.expires_in>86400)fail(503,'Zoho could not authorise the selected region. Review its credentials and permissions.');
      access={value:data.access_token,expires:Date.now()+data.expires_in*1000};return access.value;
    })().finally(()=>{refreshing=null;});
    return refreshing;
  }
  async function request(path,init={},onDispatch) {
    const auth=await accessToken();
    try{onDispatch?.();return await responseJson(fetchImpl,base+'/crm/v8'+path,{...init,headers:{Authorization:`Zoho-oauthtoken ${auth}`,...init.headers}},'Zoho');}
    catch(error){if(error.status===503)access=null;throw error;}
  }
  const names=[...new Set([...fields,'Modified_Time'])].join(',');
  const parse=row=>{if(!row)missing();return project(row.id,row,row.Modified_Time,fields);};
  const read=async id=>{if(!recordId(id))fail(400,'Invalid Zoho contact ID.');const data=await request(`/Contacts/${id}?${new URLSearchParams({fields:names})}`);if(!data || (Array.isArray(data.data)&&!data.data.length))missing();if(!Array.isArray(data.data)||data.data.length!==1||data.data[0].id!==id)malformed();return parse(data.data[0]);};
  async function inspect() {
    const data=await request('/settings/fields?module=Contacts');if(!Array.isArray(data?.fields)||data.fields.length>5000)malformed();
    const available=data.fields.filter(p=>object(p) && fieldName(p.api_name) && ['text','textarea','email','phone','website','integer','bigint','double','decimal','currency','boolean','date','datetime','picklist'].includes(p.data_type) && p.visible!==false && !p.private?.restricted && !p.crypt);
    if(fields.some(key=>!available.some(p=>p.api_name===key)))fail(400,'A selected Zoho field is unavailable, restricted or unsupported. Review the mapping.');
    return {provider:'zoho',object:'Contacts',conditionalUpdates:true,autoWriteSupported:true,strongVersionMatch:false,updateCondition:'provider_timestamp',fields:available.map(p=>{
      const updateable=p.operation_type?.api_update===true && p.read_only===false && p.field_read_only===false && !['id','Modified_Time'].includes(p.api_name);
      return {key:p.api_name,label:String(p.field_label||p.api_name).slice(0,200),type:p.data_type,updateable,writable:writable.has(p.api_name) && updateable};
    }),notice:'Zoho checks If-Unmodified-Since and every update is read back. Timestamp conditions are not collision-free version tokens; same-timestamp concurrent edits remain a limitation. Enable only reviewed routine fields.'};
  }
  return {inspect,read,async list({cursor,limit=100}={}) {
    pageInput(cursor,limit,200);const query=new URLSearchParams({fields:names,per_page:String(limit),sort_by:'id',sort_order:'asc'});if(cursor)query.set('page_token',cursor);
    const data=await request('/Contacts?'+query);if(data===null)return {records:[],nextCursor:null};
    if(!Array.isArray(data?.data)||data.data.length>limit||!object(data.info)||typeof data.info.more_records!=='boolean')malformed();
    const next=data.info.more_records ? data.info.next_page_token : null;
    if(data.info.more_records && (typeof next!=='string'||!next||next.length>4096||next===cursor))malformed();
    return {records:data.data.map(parse),nextCursor:next??null};
  },async update(id,{changes,expectedVersion,expectedFields,beforeWrite}={}) {
    let dispatched=false;
    try {
      if(beforeWrite!==undefined && typeof beforeWrite!=='function')fail(400,'The write permission check must be a server-side function.');
      const metadata=(await inspect()).fields;validateChanges(changes,expectedVersion,metadata,writable);
      if(!object(expectedFields) || Object.keys(expectedFields).length!==fields.length || Object.keys(expectedFields).some(key=>!fields.includes(key)) || fields.some(key=>typeof expectedFields[key]!=='string'))fail(400,'Supply all selected field values from the reviewed CRM read before updating.');
      const current=await read(id);
      if(current.version!==expectedVersion || fields.some(key=>current.fields[key]!==expectedFields[key]))conflict();
      const data=await request(`/Contacts/${id}`,{method:'PUT',headers:{'Content-Type':'application/json','If-Unmodified-Since':expectedVersion},body:JSON.stringify({data:[{...changes,id}],trigger:[],skip_feature_execution:[{name:'cadences'}]})},()=>{
        // Recheck durable call permissions after all provider/OAuth waits, immediately before mutation dispatch.
        const guard=beforeWrite?.();
        if(guard===false)fail(403,'CRM write permission was revoked before dispatch.');
        if(guard && typeof guard.then==='function'){Promise.resolve(guard).catch(()=>{});fail(400,'The final CRM permission check must run synchronously.');}
        dispatched=true;
      });
      const result=Array.isArray(data?.data) && data.data.length===1 ? data.data[0] : null;
      if(result?.status==='error' && result.code==='ALREADY_MODIFIED')throw new CrmWriteError(409,'Zoho rejected the update because the contact changed. Read it again and review the proposed changes.','rejected');
      const rejectedCodes=['INVALID_DATA','INVALID_MODULE','INVALID_URL_PATTERN','MANDATORY_NOT_FOUND','NO_PERMISSION','OAUTH_SCOPE_MISMATCH','AUTHORIZATION_FAILED','DUPLICATE_DATA','RECORD_LOCKED','NOT_APPROVED','DEPENDENT_MISMATCH','LIMIT_EXCEEDED'];
      if(result?.status==='error' && rejectedCodes.includes(result.code))throw new CrmWriteError(400,'Zoho rejected the update. Review field values, permissions and record restrictions.','rejected');
      if(result?.status!=='success' || result.code!=='SUCCESS' || result.details?.id!==id)fail(502,'Zoho did not confirm the contact update. Check the CRM before retrying.');
      return confirmed(await read(id),changes);
    } catch(error) { throw writeFailure(error,dispatched ? 'unknown' : 'rejected'); }
  }};
}
