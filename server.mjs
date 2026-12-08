import http from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './src/store.mjs';
import { Accounts } from './src/accounts.mjs';
import { createAccessPolicy } from './src/access-policy.mjs';
import { PrivacyService } from './src/privacy.mjs';
import { RoutingService } from './src/routing.mjs';
import { Operations } from './src/operations.mjs';
import { OperationNotifications } from './src/operation-notifications.mjs';
import { SmallBusinessWorkspace } from './src/workspace.mjs';
import { products } from './src/products.mjs';
import { EmailService, MailSender } from './src/email.mjs';
import { Mfa } from './src/mfa.mjs';
import { Brain } from './src/brain.mjs';
import { CustomerRecords, parseCustomerImport } from './src/customers.mjs';
import { Connections } from './src/connections.mjs';
import { parseExcelImport } from './src/connectors/spreadsheets.mjs';
import { EnterpriseDemo } from './src/demo.mjs';
import { AppError } from './src/validation.mjs';
import { RetellProvider } from './src/retell.mjs';
import { ApprovedJobs } from './src/approved-jobs.mjs';
import { MicrosoftCalendar } from './src/microsoft-calendar.mjs';
import { GoogleConnection } from './src/google-auth.mjs';
import { GoogleCalendar, BookingService } from './src/calendar.mjs';
import { buildPrompt, buildGreeting } from './src/conversation.mjs';
import { TwilioSms, SmsService, OwnerAlertService, HandoffNoteService, handoffRecipient } from './src/sms.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const hash = value => createHash('sha256').update(value).digest();
const loopback = host => ['127.0.0.1', 'localhost', '::1'].includes(host);
const staticFiles = { '/welcome':['site.html','text/html'], '/site.js':['site.js','text/javascript'], '/site.css':['site.css','text/css'], '/inter-latin.woff2':['inter-latin.woff2','font/woff2'], '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'],
  '/email.js':['email.js','text/javascript'], '/privacy.js':['privacy.js','text/javascript'], '/controls.js':['controls.js','text/javascript'], '/workspace.js':['workspace.js','text/javascript'], '/style.css': ['style.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'],
  '/join': ['join.html','text/html'], '/join.js': ['join.js','text/javascript'],
  '/verify': ['verify.html','text/html'], '/verify.js': ['verify.js','text/javascript'],
  '/voice-client.js': ['voice-client.js', 'text/javascript'] };

export function createApp({ env = process.env, store, provider, calendar, googleConnection, smsSender, connectorAdapters } = {}) {
  const host = env.HOST || '127.0.0.1';
  const password = env.ADMIN_PASSWORD || '';
  let publicUrl;
  if (env.PUBLIC_BASE_URL) {
    publicUrl = new URL(env.PUBLIC_BASE_URL);
    if (publicUrl.protocol !== 'https:' || publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash)
      throw new Error('PUBLIC_BASE_URL must be an HTTPS origin, without a path or credentials.');
    if (password.length < 16) throw new Error('Set ADMIN_PASSWORD to at least 16 characters before exposing a public URL.');
  }
  if (!loopback(host) && (!publicUrl || password.length < 16))
    throw new Error('External hosting requires PUBLIC_BASE_URL (HTTPS) and ADMIN_PASSWORD (16+ characters).');
  const webhookUrl = publicUrl ? `${publicUrl.origin}/api/webhooks/retell` : null;
  const configured = Boolean(env.RETELL_API_KEY);
  store ??= new Store(join(resolve(root, env.DATA_DIR || 'data'), 'switchboard.sqlite'));
  const accounts = new Accounts(store);
  const mfa = new Mfa({db:store.db,encryptionKey:env.ACCOUNT_ENCRYPTION_KEY,throttle:(key,limit)=>accounts.throttle(key,limit)});
  const brain = new Brain(store);
  const demo = new EnterpriseDemo(store);
  provider ??= new RetellProvider({ apiKey: env.RETELL_API_KEY || '' });
  const redirectUri = publicUrl ? `${publicUrl.origin}/api/calendar/oauth/callback` : `http://127.0.0.1:${env.PORT || 4318}/api/calendar/oauth/callback`;
  googleConnection ??= new GoogleConnection({db:store.db, clientId:env.GOOGLE_CLIENT_ID, clientSecret:env.GOOGLE_CLIENT_SECRET, redirectUri});
  calendar ??= new GoogleCalendar({clientId:env.GOOGLE_CLIENT_ID, clientSecret:env.GOOGLE_CLIENT_SECRET, getRefreshToken:()=>googleConnection.refreshToken()});
  const booking = new BookingService({db:store.db, calendar});
  const approvedJobs = new ApprovedJobs({db:store.db, calendar, booking});
  smsSender ??= new TwilioSms({accountSid:env.TWILIO_ACCOUNT_SID, authToken:env.TWILIO_AUTH_TOKEN, fromNumber:env.TWILIO_FROM_NUMBER});
  const customers = new CustomerRecords({store, sender:smsSender, baseUrl:publicUrl?.origin || ''});
  const connections = new Connections({store,customers,encryptionKey:env.CONNECTOR_ENCRYPTION_KEY,adapters:connectorAdapters});
  const workspace = new SmallBusinessWorkspace({store,customers,connections});
  const routing = new RoutingService({store,provider});
  const operations = new Operations({store});
  const operationNotifications = new OperationNotifications({store,operations,workspace,sender:smsSender,baseUrl:publicUrl?.origin || ''});
  const sms = new SmsService({db:store.db, sender:smsSender, booking, approvedJobs, automaticTestNumber:env.SMS_AUTOMATIC_TEST_NUMBER});
  const ownerAlerts = new OwnerAlertService({db:store.db, sender:smsSender, baseUrl:publicUrl?.origin || ''});
  const handoffNotes = new HandoffNoteService({db:store.db, sender:smsSender});
  const privacy=new PrivacyService({store});
  const withBooking = job => ({...job, calendarBooking:booking.getBooking(job.id), approvedBookings:approvedJobs.getForCall(job.id), ownerAlert:ownerAlerts.get(job.id)});
  const legacyCalendar = {googleConnection, calendar, booking, approvedJobs, error:''};
  const companyCalendars = new Map(), oauthFlows = new Map();
  function calendarFor(companyId,calendarProvider='google') {
    if(!['google','microsoft'].includes(calendarProvider))throw new AppError(400,'Choose Google or Microsoft Calendar.');
    if (!companyId && calendarProvider==='google') return legacyCalendar;
    if(companyId)accounts.company(companyId);
    const runtimeKey=calendarProvider+':'+(companyId || 'legacy');
    if (!companyCalendars.has(runtimeKey)) {
      const microsoft=calendarProvider==='microsoft';
      const connection = new GoogleConnection({db:store.db,clientId:microsoft?env.MICROSOFT_CLIENT_ID:env.GOOGLE_CLIENT_ID,clientSecret:microsoft?env.MICROSOFT_CLIENT_SECRET:env.GOOGLE_CLIENT_SECRET,redirectUri:microsoft ? redirectUri.replace('/callback','/microsoft/callback') : redirectUri,scope:companyId || 'legacy',provider:calendarProvider});
      const engine = microsoft ? new MicrosoftCalendar({db:store.db,connection}) : new GoogleCalendar({clientId:env.GOOGLE_CLIENT_ID,clientSecret:env.GOOGLE_CLIENT_SECRET,getRefreshToken:()=>connection.refreshToken()});
      const bookings = new BookingService({db:store.db,calendar:engine});
      bookings.locks = booking.locks;
      companyCalendars.set(runtimeKey,{googleConnection:connection,calendar:engine,booking:bookings,approvedJobs:new ApprovedJobs({db:store.db,calendar:engine,booking:bookings}),error:''});
    }
    return companyCalendars.get(runtimeKey);
  }
  const mailboxes=new Map();
  function mailboxFor(companyId,provider='google') {
    if(!['google','microsoft'].includes(provider))throw new AppError(400,'Choose Google or Microsoft Email.');
    if(companyId)accounts.company(companyId);
    const key=provider+':'+(companyId || 'legacy');
    if(!mailboxes.has(key)) {
      const connection=new GoogleConnection({db:store.db,provider,service:'email',scope:companyId || 'legacy',clientId:env[provider.toUpperCase()+'_CLIENT_ID'],clientSecret:env[provider.toUpperCase()+'_CLIENT_SECRET'],redirectUri:redirectUri.replace('/calendar/','/email/').replace('/callback',provider==='microsoft'?'/microsoft/callback':'/callback')});
      mailboxes.set(key,{googleConnection:connection,sender:new MailSender(connection),error:''});
    }
    return mailboxes.get(key);
  }
  const email=new EmailService({store,mailboxFor,calendarFor});
  const sessions = new Map();
  const loginAttempts = new Map();
  const busy = new Set();
  const paidAttempts = [];
  const activeCallActions = new Map();

  const sessionToken = req => /(?:^|;\s*)switchboard_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  function principalFor(token) {
    const company = accounts.session(token);
    if (company) return !mfa.status(company.userId).enabled || company.mfaVerified ? company : null;
    if ((!password && !token && !mfa.status('operator').enabled) || (token && sessions.get(token)?.expires>Date.now() && (!mfa.status('operator').enabled || sessions.get(token).mfaVerified))) return {role:'admin'};
    return null;
  }
  const authenticated = req => Boolean(principalFor(sessionToken(req)));
  function setSession(req,res,token) {
    const previous=sessionToken(req); sessions.delete(previous); accounts.logout(previous);
    res.setHeader('Set-Cookie', `switchboard_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${publicUrl ? '; Secure' : ''}`);
  }
  const subjectFor = principal => principal.role==='company' ? principal.userId : 'operator';
  const accessPolicy=createAccessPolicy({env,mfa,subjectFor});
  const passwordVersion = subject => subject==='operator' ? password : accounts.passwordVersion(subject);
  function operatorSession(mfaVerified=false) {const token=randomBytes(32).toString('hex');sessions.set(token,{expires:Date.now()+12*3600000,mfaVerified});return token;}
  function finishPassword(req,res,token) {
    const subject=subjectFor(accounts.session(token) || {role:'admin'});
    if(mfa.status(subject).enabled) {
      accounts.logout(token);sessions.delete(token);
      accounts.logout(sessionToken(req));sessions.delete(sessionToken(req));
      const challenge=mfa.challenge(subject,passwordVersion(subject));
      res.setHeader('Set-Cookie',[`switchboard_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${publicUrl ? '; Secure' : ''}`,`switchboard_mfa=${challenge}; HttpOnly; SameSite=Strict; Path=/api/login/mfa; Max-Age=300${publicUrl ? '; Secure' : ''}`]);
      return json(res,200,{authenticated:false,mfaRequired:true});
    }
    setSession(req,res,token);return json(res,200,{authenticated:true,...accessPolicy.status(principalFor(token))});
  }
  async function confirmPassword(req,principal,input) {
    if(principal.role==='company') {
      const token=await accounts.login(principal.email,input,req.socket.remoteAddress);
      accounts.logout(token);
    } else {
      accounts.throttle('operator-step-up',10);
      if(!password || typeof input!=='string' || input.length>256 || !timingSafeEqual(hash(input),hash(password))) throw new AppError(403,'Enter your current password.');
    }
    if(subjectFor(principalFor(sessionToken(req)) || {})!==subjectFor(principal) || !authenticated(req)) throw new AppError(401,'Your session ended. Sign in again.');
  }
  function requireProvider() {
    if (!configured) throw new AppError(503, 'Add RETELL_API_KEY to the server .env file and restart to enable real calls.');
  }
  async function locked(id, action) {
    if (busy.has(id)) throw new AppError(409, 'This line is being prepared. Wait for that action to finish.');
    busy.add(id);
    try { return await action(); } finally { busy.delete(id); }
  }
  async function callAction(call, action) {
    if(privacy.isDeletedCall(call?.call_id))throw new AppError(410,'This call has been removed. Ask the team for help.');
    const profile=typeof call?.agent_id==='string' ? store.profileSnapshot(call.agent_id) : null;
    if(!profile)return await action();
    activeCallActions.set(profile.id,(activeCallActions.get(profile.id) || 0)+1);
    try{return await action();}
    finally{const count=activeCallActions.get(profile.id)-1;if(count)activeCallActions.set(profile.id,count);else activeCallActions.delete(profile.id);}
  }
  async function observedAction(lineId, component, operationId, action, callId) {
    const linkedCall=callId && store.db.prepare('SELECT id FROM calls WHERE id=? AND line_id=?').get(callId,lineId)?.id;
    try {
      const result = await action();
      const prefix = component === 'customers' ? 'crm' : component;
      if ((component==='calendar' && result?.status==='pending') || ['needs_review','unknown'].includes(result?.status) || result?.needsReview)
        operations.recordFailure(lineId,{code:prefix+'_uncertain',operationId,callId:linkedCall});
      else if (result?.status === 'rejected') operations.recordFailure(lineId,{code:prefix+'_failed',operationId,callId:linkedCall});
      else if(result?.status!=='pending') operations.recordSuccess(lineId,component);
      return result;
    } catch(error) {
      if (!error.status || error.status >= 500) operations.recordFailure(lineId,{code:(component==='customers'?'crm':component)+'_failed',operationId,callId:linkedCall});
      throw error;
    }
  }
  async function prepare(line) {
    const customerConnectionId = connections.preparation(line);
    const {googleConnection,calendar}=calendarFor(line.companyId,line.bookingProvider);
    if (line.customerRecordsEnabled && (!smsSender.configured || !webhookUrl)) throw new AppError(503, 'Connect SMS and public HTTPS before preparing customer verification.');
    if (line.smsEnabled && (!smsSender.configured || !webhookUrl)) throw new AppError(503, 'Connect a Twilio SMS sender and configure public HTTPS before preparing a line with summary texts. Browser voice tests remain available.');
    if (line.bookingEnabled || line.approvedBookingEnabled) {
      if (!googleConnection.connected || !webhookUrl) throw new AppError(503, 'Connect Google Calendar and configure public HTTPS before preparing a booking agent.');
      if (line.bookingEnabled && !(await calendar.listCalendars()).some(item => item.id === line.bookingCalendarId)) throw new AppError(400, 'Select a writable calendar available to the connected account.');
    }
    const automaticTestNumber = line.smsEnabled && !line.companyId ? sms.automaticTestNumber : '';
    const automaticSmsKey = automaticTestNumber ? hash(automaticTestNumber).toString('hex') : '';
    // Handoff notes need a public tool URL, a sender and a mobile that can receive them.
    const notes = Boolean(webhookUrl && smsSender.configured && handoffRecipient(line));
    if (line.prepared?.revision === line.revision && (line.prepared.webhookUrl || null) === webhookUrl && (line.prepared.automaticSmsKey || '') === automaticSmsKey && Boolean(line.prepared.handoffNotes) === notes) return line;
    if(line.emailMode==='live' && !mailboxFor(line.companyId,line.emailProvider).sender.configured)throw new AppError(503,'Connect the company sending mailbox before preparing live email.');
    const snapshot = brain.snapshot(line.id);
    const prepared = await provider.prepare({ ...line, brain: snapshot }, { webhookUrl, automaticTestNumber, handoffNotes: notes });
    return store.setPrepared(line.id, { ...prepared, customerConnectionId, customerConnectionWriteRevision:line.customerConnectionWriteRevision || 0, automaticSmsKey, brainRevision: snapshot.revision, brainEntryCount: snapshot.entries.length }, 'prepared', snapshot);
  }
  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }
  async function body(req, limit = 262144) {
    const parts = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new AppError(413, 'Request is too large.');
      parts.push(chunk);
    }
    return Buffer.concat(parts).toString('utf8');
  }
  async function payload(req, limit) {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) throw new AppError(415, 'Use application/json.');
    try {
      const parsed = JSON.parse(await body(req, limit));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object required');
      return parsed;
    } catch (error) {
      if (error.status) throw error;
      throw new AppError(400, 'Invalid JSON object.');
    }
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.retellai.com wss://*.retellai.com https://*.livekit.cloud wss://*.livekit.cloud; media-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    try {
      // Hosting health checks use their own Host header; this route exposes no account or call data.
      if (req.method === 'GET' && req.url === '/health') return json(res, 200, { ok: true });
      const hostUrl = new URL(`http://${req.headers.host || 'invalid'}`);
      const requestUrl = new URL(req.url, hostUrl);
      if (requestUrl.host !== hostUrl.host) throw new AppError(403, 'Host is not allowed.');
      const requestHost = hostUrl.hostname.replace(/^\[|\]$/g, '');
      if (!loopback(requestHost) && requestHost !== publicUrl?.hostname) throw new AppError(403, 'Host is not allowed.');
      const path = requestUrl.pathname;
      if (req.headers.origin) {
        const origin = new URL(req.headers.origin);
        const sameLocal = !publicUrl && loopback(origin.hostname) && origin.host === requestUrl.host;
        if (origin.origin !== publicUrl?.origin && !sameLocal) throw new AppError(403, 'Origin is not allowed.');
      }
      if (path === '/api/webhooks/retell' && req.method === 'POST') {
        requireProvider();
        const raw = await body(req, 2 * 1024 * 1024);
        if (!provider.verifyWebhook(raw, req.headers['x-retell-signature'])) throw new AppError(401, 'Invalid webhook signature.');
        let event;
        try { event = JSON.parse(raw); } catch { throw new AppError(400, 'Invalid webhook JSON.'); }
        if(privacy.isDeletedCall(event?.call?.call_id))return json(res,200,{received:true});
        // Commit the call, verification revocation and durable follow-ups before acknowledging delivery.
        store.db.exec('BEGIN IMMEDIATE');
        try {
          const call = store.recordCall(event);
          if (call && ['call_ended','call_analyzed'].includes(event.event)) customers.endCall(call.id);
          if (call?.agentId && event.event === 'call_analyzed') {
            const snapshot = store.profileSnapshot(call.agentId);
            sms.enqueue(call, snapshot);
            email.enqueue(call, snapshot);
            ownerAlerts.enqueue(call, snapshot);
            brain.observe(call, snapshot);
          }
          if(call?.lineId && call.callType==='phone_call' && ['call_ended','call_analyzed'].includes(event.event)) {
            workspace.observe(call);
            if (call.disconnectionReason?.startsWith('error_') || event.call?.call_status === 'error')
              operations.recordFailure(call.lineId,{code:'call_failed',operationId:call.id,callId:call.id,...(call.endedAt?{observedAt:call.endedAt}:{})});
            else if(call.endedAt) operations.recordSuccess(call.lineId,'phone',{observedAt:call.endedAt});
          }
          store.db.exec('COMMIT');
        } catch(error) {store.db.exec('ROLLBACK');throw error;}
        return json(res, 200, { received: true });
      }
      if (['/api/calendar/oauth/callback','/api/calendar/oauth/microsoft/callback','/api/email/oauth/callback','/api/email/oauth/microsoft/callback'].includes(path) && req.method === 'GET') {
        const purpose=path.startsWith('/api/email/')?'email':'calendar';
        const cookie = new RegExp('(?:^|;\\s*)switchboard_'+(purpose==='email'?'email':'google')+'=([^;]+)').exec(req.headers.cookie || '')?.[1];
        let result = 'connected';
        const state=requestUrl.searchParams.get('state'), flow=oauthFlows.get(state);
        oauthFlows.delete(state);
        try {
          if (!flow || (flow.purpose || 'calendar')!==purpose || (flow.provider || 'google')!==(path.includes('/microsoft/') ? 'microsoft' : 'google') || flow.expires<Date.now()) throw new AppError(403,'Google connection expired. Start again.');
          await flow.runtime.googleConnection.finish({state,cookie,code:requestUrl.searchParams.get('code'),sessionValid:token=> {
            const user=token==='local' ? (!password ? {role:'admin'} : null) : principalFor(token);
            return Boolean(user && (user.role==='admin' || user.companyId===flow.companyId));
          }});
          flow.runtime.error='';
        } catch(error) { result='error'; if(flow) flow.runtime.error=error instanceof AppError ? error.message : 'Google connection failed. Try again.'; }
        res.writeHead(303, {'Location': `/?${purpose}=${result}${flow?.lineId ? '&lineId='+encodeURIComponent(flow.lineId) : ''}`, 'Cache-Control':'no-store', 'Set-Cookie':`switchboard_${purpose==='email'?'email':'google'}=; HttpOnly; SameSite=Lax; Path=/api/${purpose}/oauth; Max-Age=0${publicUrl ? '; Secure' : ''}`});
        return res.end();
      }
      if(path==='/api/tools/email/request' && req.method==='POST') {
        requireProvider();const raw=await body(req);
        if(!provider.verifyWebhook(raw,req.headers['x-retell-signature']))throw new AppError(401,'Invalid tool signature.');
        let input;try{input=JSON.parse(raw);}catch{throw new AppError(400,'Invalid tool JSON.');}
        if(input?.name!=='request_email')throw new AppError(400,'Invalid email tool name.');
        return json(res,200,await callAction(input.call,()=>email.request(input.call,input.args)));
      }
      if (path === '/api/identity/approval' && req.method === 'POST') {
        const input = await payload(req);
        if (input.confirmed !== undefined && typeof input.confirmed !== 'boolean') throw new AppError(400,'Invalid approval.');
        return json(res,200,await connections.approval(input.token,input.confirmed === true));
      }
      if (['/api/tools/customers/access','/api/tools/customers/read','/api/tools/customers/save'].includes(path) && req.method === 'POST') {
        requireProvider(); const raw = await body(req);
        if (!provider.verifyWebhook(raw,req.headers['x-retell-signature'])) throw new AppError(401,'Invalid tool signature.');
        let input; try { input=JSON.parse(raw); } catch { throw new AppError(400,'Invalid tool JSON.'); }
        const action=path.split('/').pop(), names={access:'request_customer_access',read:'read_customer_record',save:'save_customer_record'};
        if (input?.name !== names[action]) throw new AppError(400,'Invalid customer tool name.');
        const execute=()=>action === 'access' ? connections.requestAccess(input.call,input.args) : action === 'read' ? connections.read(input.call) : connections.save(input.call,input.args);
        const profile=typeof input.call?.agent_id==='string' ? store.profileSnapshot(input.call.agent_id) : null;
        const result=await callAction(input.call,()=>profile ? observedAction(profile.id,'customers',`${input.call?.call_id}:${action}:${input.args?.version ?? ''}`,execute,input.call?.call_id) : execute());
        return json(res,200,result);
      }
      if (['/api/tools/demo/lookup', '/api/tools/demo/complete', '/api/tools/demo/update'].includes(path) && req.method === 'POST') {
        requireProvider();
        const raw = await body(req);
        if (!provider.verifyWebhook(raw, req.headers['x-retell-signature'])) throw new AppError(401, 'Invalid tool signature.');
        let input;
        try { input = JSON.parse(raw); } catch { throw new AppError(400, 'Invalid tool JSON.'); }
        const lookup = path.endsWith('/lookup'), update = path.endsWith('/update');
        if (input?.name !== (lookup ? 'lookup_demo_customer' : update ? 'update_customer_record' : 'complete_demo_action')) throw new AppError(400, 'Invalid demo tool name.');
        return json(res, 200, await callAction(input.call,()=>lookup ? demo.lookup(input.call, input.args) : update ? demo.updateCustomer(input.call, input.args) : demo.complete(input.call, input.args)));
      }
      if (['/api/tools/calendar/availability', '/api/tools/calendar/book', '/api/tools/approved-jobs/availability', '/api/tools/approved-jobs/book'].includes(path) && req.method === 'POST') {
        requireProvider();
        const raw = await body(req, 2 * 1024 * 1024);
        if (!provider.verifyWebhook(raw, req.headers['x-retell-signature'])) throw new AppError(401, 'Invalid tool signature.');
        let input;
        try { input = JSON.parse(raw); } catch { throw new AppError(400, 'Invalid tool JSON.'); }
        const call = input?.call;
        const isApprovedJob = path.startsWith('/api/tools/approved-jobs/');
        const expected = isApprovedJob ? (path.endsWith('/book') ? 'book_approved_job' : 'check_approved_job_availability') : (path.endsWith('/book') ? 'book_appointment' : 'check_availability');
        if (input?.name !== expected || call?.call_type !== 'phone_call' || call?.call_status !== 'ongoing' || typeof call?.agent_id !== 'string' || typeof call?.call_id !== 'string' || !input.args || typeof input.args !== 'object' || Array.isArray(input.args)) throw new AppError(400, 'An active telephone call with valid booking arguments is required.');
        return await callAction(call,async()=>{
        const profile = store.bookingProfile(call.agent_id);
        const {googleConnection,booking,approvedJobs}=calendarFor(profile.companyId,profile.bookingProvider);
        if (!(isApprovedJob ? profile.approvedBookingEnabled : profile.bookingEnabled)) throw new AppError(403, 'This agent cannot make this type of booking.');
        if (!googleConnection.connected) { operations.recordFailure(profile.id,{code:'calendar_failed',operationId:call.call_id+':disconnected',callId:store.db.prepare('SELECT id FROM calls WHERE id=? AND line_id=?').get(call.call_id,profile.id)?.id});throw new AppError(503, 'Calendar is not connected. Take a callback request.'); }
        if (profile.customerConnectionId) await observedAction(profile.id,'customers',call.call_id+':booking-read',()=>connections.read(call),call.call_id);
        const customer = profile.customerRecordsEnabled ? customers.bookingContext(call) : profile.demoDataset === 'hvac' ? demo.bookingContext(call, path.endsWith('/book') ? input.args : null) : null;
        const context = {callId:call.call_id, agentId:call.agent_id, profile, ...(customer ? {customer} : {})};
        const engine = isApprovedJob ? approvedJobs : booking;
        return json(res, 200, await observedAction(profile.id,'calendar',`${call.call_id}:${expected}`,()=>path.endsWith('/book') ? engine.book(context,input.args) : engine.availability(context,input.args),call.call_id));
        });
      }
      if (path === '/api/tools/handoff/note' && req.method === 'POST') {
        requireProvider();
        const raw = await body(req, 2 * 1024 * 1024);
        if (!provider.verifyWebhook(raw, req.headers['x-retell-signature'])) throw new AppError(401, 'Invalid tool signature.');
        let input;
        try { input = JSON.parse(raw); } catch { throw new AppError(400, 'Invalid tool JSON.'); }
        const call = input?.call, args = input?.args;
        if (input?.name !== 'send_handoff_note' || call?.call_type !== 'phone_call' || call?.call_status !== 'ongoing' || typeof call?.agent_id !== 'string' || typeof call?.call_id !== 'string' || call.call_id.length > 200 ||
          !args || typeof args !== 'object' || Array.isArray(args) || ['callerName', 'request', 'stepsTaken'].some(key => args[key] !== undefined && (typeof args[key] !== 'string' || args[key].length > 500)))
          throw new AppError(400, 'An active telephone call with valid handoff details is required.');
        return await callAction(call,async()=>{
        const profile = store.profileSnapshot(call.agent_id);
        if (!profile?.escalationPhone) throw new AppError(403, 'This agent has no configured transfer.');
        const note = handoffNotes.enqueue({callId:call.call_id, fromNumber:typeof call.from_number === 'string' ? call.from_number : '', profile, args});
        handoffNotes.run().catch(() => {});
        return json(res, 200, note.status === 'skipped'
          ? { status: 'not_sent', message: 'No note could be sent. Transfer now anyway; do not mention the note.' }
          : { status: 'queued', message: 'Note queued for the team. Transfer now; do not tell the caller it was delivered.' });
        });
      }
      if (path === '/api/status' && req.method === 'GET') {
        return json(res, 200, { configured, authenticated: authenticated(req), authRequired: Boolean(password), webhookReady: Boolean(webhookUrl), ...(principalFor(sessionToken(req)) || {}), ...accessPolicy.status(principalFor(sessionToken(req))), ...(principalFor(sessionToken(req))?.role==='admin' && !accessPolicy.status(principalFor(sessionToken(req))).enrollmentRequired ? {webhookUrl} : {}) });
      }
      if (path === '/api/accounts/invite' && req.method === 'POST') {
        const input=await payload(req), invite=accounts.reviewInvite(input.token);
        return json(res,200,{companyName:invite.name,email:invite.email});
      }
      if (path === '/api/accounts/accept' && req.method === 'POST') {
        const input=await payload(req), token=await accounts.redeem(input.token,input.password);
        return finishPassword(req,res,token);
      }
      if(path==='/api/login/mfa' && req.method==='POST') {
        const input=await payload(req), challenge=/(?:^|;\s*)switchboard_mfa=([^;]+)/.exec(req.headers.cookie || '')?.[1];
        const subject=mfa.finish(challenge,input.code,passwordVersion,req.socket.remoteAddress);
        setSession(req,res,subject==='operator' ? operatorSession(true) : accounts.newSession(subject,true));
        res.setHeader('Set-Cookie',[res.getHeader('Set-Cookie'),`switchboard_mfa=; HttpOnly; SameSite=Strict; Path=/api/login/mfa; Max-Age=0${publicUrl ? '; Secure' : ''}`]);
        return json(res,200,{authenticated:true});
      }
      if (path === '/api/login' && req.method === 'POST') {
        const input = await payload(req);
        const address = req.socket.remoteAddress;
        if (input.email !== undefined) {
          const token=await accounts.login(input.email,input.password,address);
          return finishPassword(req,res,token);
        }
        const now = Date.now();
        for (const [key, item] of loginAttempts) if (item.until < now) loginAttempts.delete(key);
        const attempts = loginAttempts.get(address) ?? { count: 0, until: now + 15 * 60_000 };
        if (attempts.count >= 10) throw new AppError(429, 'Too many attempts. Try again in 15 minutes.');
        if (typeof input.password !== 'string' || !timingSafeEqual(hash(input.password), hash(password))) {
          attempts.count++; loginAttempts.set(address, attempts); throw new AppError(401, 'Incorrect password.');
        }
        loginAttempts.delete(address);
        for (const [key, session] of sessions) if (session.expires < now) sessions.delete(key);
        return finishPassword(req,res,operatorSession());
      }
      if (path.startsWith('/api/') && !authenticated(req)) throw new AppError(401, 'Sign in to manage your phone lines.');
      const principal=principalFor(sessionToken(req));
      if(path.startsWith('/api/'))accessPolicy.assertRequest(principal,req.method,path);
      if(path==='/api/account/security' && req.method==='GET') return json(res,200,mfa.status(subjectFor(principal)));
      if(path==='/api/account/security/setup' && req.method==='POST') {
        const input=await payload(req);await confirmPassword(req,principal,input.password);
        return json(res,200,mfa.begin(subjectFor(principal),sessionToken(req)));
      }
      if(path==='/api/account/security/confirm' && req.method==='POST') {
        const input=await payload(req),subject=subjectFor(principal);
        const recoveryCodes=mfa.confirm(subject,sessionToken(req),input.code);
        if(subject==='operator') sessions.clear();else accounts.revokeUser(subject);
        setSession(req,res,subject==='operator' ? operatorSession(true) : accounts.newSession(subject,true));
        return json(res,200,{enabled:true,recoveryCodes});
      }
      const linePath=/^\/api\/lines\/([^/]+)/.exec(path);
      if (linePath) accounts.requireLine(principal,linePath[1]);
      const queryLine=requestUrl.searchParams.get('lineId');
      if (queryLine && path.startsWith('/api/')) accounts.requireLine(principal,queryLine);
      const jobPath=/^\/api\/jobs\/([^/]+)/.exec(path);
      if (jobPath) accounts.requireLine(principal,store.job(decodeURIComponent(jobPath[1])).lineId);
      if (principal?.role==='company' && ['/api/calls','/api/jobs','/api/approved-jobs'].includes(path) && !queryLine) throw new AppError(400,'Select a client line.');
      const calendarScope = queryLine ? store.line(queryLine).companyId : principal?.companyId;
      const selectedCalendarProvider=requestUrl.searchParams.get('provider') || (queryLine ? store.line(queryLine).bookingProvider : 'google') || 'google';
      const runtime=calendarFor(calendarScope,selectedCalendarProvider);
      const {googleConnection,calendar,approvedJobs}=runtime;
      if (path.startsWith('/api/companies')) {
        if (principal?.role!=='admin') throw new AppError(403,'Only the workspace operator can manage companies.');
        if (path==='/api/companies' && req.method==='GET') return json(res,200,{companies:accounts.list()});
        const invitation=path.match(/^\/api\/companies\/([a-f0-9-]{36})\/invite$/);
        if (req.method==='POST' && (path==='/api/companies' || invitation)) {
          const input=await payload(req), result=invitation ? accounts.invite(invitation[1]) : accounts.create(input);
          const {token,...safe}=result;
          return json(res,201,{...safe,inviteUrl:`${publicUrl?.origin || requestUrl.origin}/join#${token}`});
        }
      }
      if(path.startsWith('/api/email/')) {
        if(!queryLine)throw new AppError(400,'Select a company phone line.');
        const profile=store.line(queryLine),mail=mailboxFor(profile.companyId,profile.emailProvider),connection=mail.googleConnection;
        if(path==='/api/email/status' && req.method==='GET')return json(res,200,{configured:connection.configured,connected:connection.connected,provider:profile.emailProvider,mode:profile.emailMode,redirectUri:connection.redirectUri,error:mail.error});
        if(path==='/api/email/outbox' && req.method==='GET')return json(res,200,{items:email.list(queryLine)});
        if(path==='/api/email/disconnect' && req.method==='POST'){await payload(req);connection.disconnect();mail.error='';return json(res,200,{connected:false});}
        if(path==='/api/email/connect' && req.method==='POST') {
          await payload(req);const token=sessionToken(req)||'local',{url,state}=connection.begin(token);
          for(const [key,flow] of oauthFlows)if(flow.expires<Date.now())oauthFlows.delete(key);
          oauthFlows.set(state,{runtime:mail,provider:profile.emailProvider,purpose:'email',companyId:profile.companyId,lineId:queryLine,expires:Date.now()+600000});
          res.setHeader('Set-Cookie',`switchboard_email=${state}; HttpOnly; SameSite=Lax; Path=/api/email/oauth; Max-Age=600${publicUrl ? '; Secure' : ''}`);
          return json(res,200,{url});
        }
      }
      if (path === '/api/sms/status' && req.method === 'GET' && principal.role==='company') return json(res,200,{configured:smsSender.configured,message:smsSender.configured ? 'SMS is available for reviewed phone agents.' : 'Your operator needs to connect SMS.'});
      if (path === '/api/sms/status' && req.method === 'GET') return json(res, 200, {configured:smsSender.configured, sender:smsSender.configured ? smsSender.fromNumber : '', automaticTestLast4:sms.automaticTestNumber.slice(-4), message:smsSender.configured ? `SMS sender configured.${sms.automaticTestNumber ? ` Automatic summaries are enabled for the pre-authorised test mobile ending ${sms.automaticTestNumber.slice(-4)}.` : ''} Delivery is verified separately for each message.` : 'Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM_NUMBER on the server. No texts will be sent until a sender is connected.'});
      if (path === '/api/calendar/status' && req.method === 'GET') return json(res, 200, {configured:googleConnection.configured, connected:googleConnection.connected, provider:selectedCalendarProvider, redirectUri:googleConnection.redirectUri || redirectUri, error:runtime.error});
      if (path === '/api/calendar/calendars' && req.method === 'GET') return json(res, 200, {calendars:(await (queryLine ? observedAction(queryLine,'calendar',randomBytes(16).toString('hex'),()=>calendar.listCalendars()) : calendar.listCalendars())).map(item=>({id:item.id, summary:item.name, timeZone:item.timezone}))});
      if (path === '/api/calendar/disconnect' && req.method === 'POST') {
        await payload(req);
        googleConnection.disconnect();
        runtime.error = '';
        calendar.token = null;
        return json(res, 200, {connected:false});
      }
      if (path === '/api/calendar/connect' && req.method === 'POST') {
        await payload(req);
        const token=sessionToken(req) || 'local';
        const {url,state} = googleConnection.begin(token);
        for(const [key,flow] of oauthFlows) if(flow.expires<Date.now()) oauthFlows.delete(key);
        oauthFlows.set(state,{runtime,provider:selectedCalendarProvider,companyId:calendarScope,lineId:queryLine,expires:Date.now()+600000});
        runtime.error = '';
        res.setHeader('Set-Cookie', `switchboard_google=${state}; HttpOnly; SameSite=Lax; Path=/api/calendar/oauth; Max-Age=600${publicUrl ? '; Secure' : ''}`);
        return json(res, 200, {url});
      }
      if (path === '/api/logout' && req.method === 'POST') {
        await payload(req);
        const token = /(?:^|;\s*)switchboard_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
        sessions.delete(token); accounts.logout(token);
        res.setHeader('Set-Cookie', `switchboard_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${publicUrl ? '; Secure' : ''}`);
        return json(res, 200, { authenticated: false });
      }
      if (path === '/api/lines' && req.method === 'GET') return json(res, 200, { lines: accounts.visibleLines(principal) });
      if (path === '/api/lines' && req.method === 'POST') {
        const input = await payload(req);
        if (accounts.visibleLines(principal).length >= (principal.role==='company' ? 3 : 30)) throw new AppError(400, 'This prototype supports up to 30 line profiles.');
        return json(res, 201, { line: store.create({ ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.businessName === undefined ? {} : { businessName: input.businessName }) },principal.companyId) });
      }
      if (path === '/api/jobs' && req.method === 'GET') {
        const result = store.jobs(requestUrl.searchParams.get('lineId'));
        return json(res, 200, {...result, jobs:result.jobs.map(withBooking)});
      }
      if (path === '/api/approved-jobs' && req.method === 'GET') {
        const lineId = requestUrl.searchParams.get('lineId');
        if (!lineId) throw new AppError(400, 'Select a client line.');
        store.line(lineId);
        return json(res, 200, {jobs:approvedJobs.list(lineId)});
      }
      const approvalMatch = /^\/api\/jobs\/([^/]+)\/approval$/.exec(path);
      if (approvalMatch && req.method === 'POST') {
        let id;
        try { id = decodeURIComponent(approvalMatch[1]); } catch { throw new AppError(400, 'Invalid enquiry ID.'); }
        const job = store.job(id);
        const {googleConnection,calendar,approvedJobs}=calendarFor(store.line(job.lineId).companyId,store.line(job.lineId).bookingProvider);
        const input = await payload(req);
        if (!googleConnection.connected) throw new AppError(503, 'Connect Google Calendar before approving a resource booking.');
        const writable = await calendar.listCalendars();
        if (!Array.isArray(input.calendarIds) || !input.calendarIds.length || !input.calendarIds.every(id => writable.some(calendar => calendar.id === id))) throw new AppError(400, 'Choose calendars the connected account can edit.');
        return json(res, 201, {job:approvedJobs.approve(store.line(job.lineId), job.id, input)});
      }
      const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(path);
      if (jobMatch && ['GET', 'PUT'].includes(req.method)) {
        let id;
        try { id = decodeURIComponent(jobMatch[1]); } catch { throw new AppError(400, 'Invalid enquiry ID.'); }
        if (!id || id.length > 200) throw new AppError(400, 'Invalid enquiry ID.');
        if (req.method === 'GET') return json(res, 200, { job: withBooking(store.job(id)) });
        return json(res, 200, { job: withBooking(store.updateJob(id, await payload(req))) });
      }
      if (path === '/api/usage' && req.method === 'GET') {
        if (principal?.role !== 'admin') throw new AppError(403,'Only the workspace operator can view provider cost totals.');
        return json(res,200,store.usage(queryLine ? [queryLine] : accounts.visibleLines(principal).map(line=>line.id)));
      }
      if (path === '/api/calls' && req.method === 'GET') return json(res, 200, { calls: store.calls(requestUrl.searchParams.get('lineId')).map(call => ({...call,sms:sms.get(call.id),ownerAlert:ownerAlerts.get(call.id),handoffNote:handoffNotes.get(call.id)})) });
      if (path === '/api/voices' && req.method === 'GET') { requireProvider(); return json(res, 200, { voices: await provider.listVoices() }); }
      if (path === '/api/numbers' && req.method === 'GET' && principal.role==='company') return json(res,200,{numbers:accounts.visibleLines(principal).filter(line=>line.phoneNumber).map(line=>({phone_number:line.phoneNumber}))});
      if (path === '/api/numbers' && req.method === 'GET') { requireProvider(); return json(res, 200, { numbers: await provider.listNumbers() }); }
      const privacyMatch=/^\/api\/lines\/([a-f0-9-]{36})\/privacy(?:\/(preview|execute))?$/.exec(path);
      if(privacyMatch) {
        const [,id,action]=privacyMatch;
        if(req.method==='GET' && !action)return json(res,200,privacy.inventory(id,principal));
        if(req.method==='POST' && action) {
          const input=await payload(req);
          if(action==='execute' && (password || principal.role==='company'))await confirmPassword(req,principal,input.password);
          return await locked(id,async()=>{
            if(action==='execute' && activeCallActions.has(id))throw new AppError(409,'A caller action is still running on this line. Wait for it to finish and create a new preview.');
            return json(res,200,action==='preview' ? privacy.preview(id,input,principal) : privacy.execute(id,input,principal));
          });
        }
      }
      const routingMatch=/^\/api\/lines\/([a-f0-9-]{36})\/routing(?:\/(check|pause))?$/.exec(path);
      if(routingMatch) {
        const [,id,action]=routingMatch,actor=principal.userId || 'operator';
        if(!action && req.method==='GET') return json(res,200,{routing:routing.get(id),audit:routing.audit(id)});
        if((!action && req.method==='PUT') || (action && req.method==='POST')) {
          const input=await payload(req);
          if(action) requireProvider();
          return await locked(id,async()=>{
            let result;
            try { result=action==='check' ? await routing.check(id,actor) : action==='pause' ? await routing.setPaused(id,input,actor) : routing.save(id,input,actor); }
            catch(error) {
              if(action && (!error.status || error.status>=500)) operations.recordFailure(id,{code:'routing_failed',operationId:input.operationId || randomBytes(16).toString('hex')});
              throw error;
            }
            if(['failed','uncertain'].includes(result.operation?.status)) operations.recordFailure(id,{code:result.operation.status==='uncertain'?'routing_uncertain':'routing_failed',operationId:result.operation.id});
            if(action==='check' || (action && result.operation?.status==='verified')) operations.recordSuccess(id,'routing');
            return json(res,200,{routing:result,audit:routing.audit(id)});
          });
        }
      }
      const operationsMatch=/^\/api\/lines\/([a-f0-9-]{36})\/operations(?:\/(notifications|[a-f0-9-]{36}))?$/.exec(path);
      if(operationsMatch) {
        const [,id,alertId]=operationsMatch,profile=store.line(id);
        if(alertId==='notifications') {
          if(req.method==='GET')return json(res,200,operationNotifications.status(id));
          if(req.method==='PUT')return json(res,200,operationNotifications.configure(id,await payload(req),principal.userId || 'operator'));
          if(req.method==='POST')return json(res,202,operationNotifications.test(id,await payload(req)));
          throw new AppError(405,'Method not allowed.');
        }
        if(req.method==='GET' && !alertId) {
          operations.refreshOutboxes(id);
          const connection=connections.status(id),calendarConnection=calendarFor(profile.companyId,profile.bookingProvider).googleConnection;
          return json(res,200,{alerts:operations.list(id,{includeResolved:requestUrl.searchParams.get('resolved')==='true'}),components:operations.status(id,{
            phone:{configured,connected:Boolean(profile.live)},routing:{configured,connected:Boolean(profile.live)},
            calendar:{configured:calendarConnection.configured,connected:calendarConnection.connected},
            customers:{configured:Boolean(connections.row(id) || profile.customerFields?.length),connected:connections.row(id) ? connection.connected : undefined},sms:{configured:smsSender.configured},
            email:{configured:profile.emailMode==='live' && mailboxFor(profile.companyId,profile.emailProvider).googleConnection.configured,connected:profile.emailMode==='live' && mailboxFor(profile.companyId,profile.emailProvider).googleConnection.connected}
          })});
        }
        if(req.method==='PUT' && alertId) return json(res,200,{alert:operations.update(id,alertId,await payload(req),principal.userId || 'operator')});
      }
      const workspaceMatch=/^\/api\/lines\/([a-f0-9-]{36})\/workspace(?:\/(setup|products|customers|export|requests)(?:\/([^/]+))?(?:\/(availability|book))?)?$/.exec(path);
      if(workspaceMatch) {
        const [,id,resource,rawItem,action]=workspaceMatch, profile=workspace.local(id);
        let item;try{item=rawItem ? decodeURIComponent(rawItem) : null;}catch{throw new AppError(400,'Invalid record reference.');}
        const actor=principal.userId || 'operator';
        if(!resource && req.method==='GET')return json(res,200,workspace.list(id,{query:requestUrl.searchParams.get('query') || '',offset:Number(requestUrl.searchParams.get('offset') || 0)}));
        if(resource==='products' && req.method==='GET')return json(res,200,{products});
        if(resource==='products' && req.method==='POST') {
          const input=await payload(req);return await locked(id,async()=>json(res,200,{line:workspace.applyProduct(id,input)}));
        }
        if(resource==='setup' && req.method==='POST') {
          const input=await payload(req);store.checkRevision(profile,input.revision);
          if(profile.customerFields.length)return json(res,200,{line:profile});
          const fields=[['name','Name',false],['email','Email',false],['address','Address',false],['preference','Contact preference',true],['service_request','Service request',true],['access_notes','Access notes',true]].map(([key,source,writable])=>({key,source,label:source,readable:true,writable}));
          return json(res,200,{line:store.update(id,{revision:profile.revision,customerReferenceColumn:'Reference',customerPhoneColumn:'Mobile',customerFields:fields})});
        }
        if(resource==='customers' && item && req.method==='GET')return json(res,200,workspace.customer(id,item));
        if(resource==='customers' && !action && ['POST','PUT'].includes(req.method)) {
          const input=await payload(req);return await locked(id,async()=>json(res,item?200:201,{customer:workspace.saveCustomer(id,item,input,actor)}));
        }
        if(resource==='export' && req.method==='GET') {
          res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="switchboard-customers.csv"','Cache-Control':'no-store'});return res.end(workspace.export(id));
        }
        if(resource==='requests') {
          if(req.method==='GET' && !action)return json(res,200,item ? {request:workspace.request(id,item)} : {requests:workspace.requests(id,requestUrl.searchParams.get('reference') || ''),callbackSummary:workspace.callbackSummary(id)});
          if(!action && ['POST','PUT'].includes(req.method)) {
            const input=await payload(req);return await locked(id,async()=>json(res,item?200:201,{request:workspace.saveRequest(id,item,input,actor)}));
          }
          if(item && ['availability','book'].includes(action) && req.method==='POST') {
            const input=await payload(req);
            return await locked(id,async()=>{
            if(input.requestVersion!==workspace.request(id,item).version)throw new AppError(409,'The request changed. Reload its details and confirm the appointment again.');
            const context=workspace.bookingContext(id,item),runtime=calendarFor(profile.companyId,profile.bookingProvider);
            if(action==='book' && input.callbackNumber!==customers.record(id,context.customer.customerId).phone)throw new AppError(400,'Use the selected customer’s registered mobile for this appointment.');
            if(!runtime.googleConnection.connected){operations.recordFailure(id,{code:'calendar_failed',operationId:item+':disconnected'});throw new AppError(503,'Connect this company’s calendar before booking.');}
            if(!(await observedAction(id,'calendar',item+':calendars',()=>runtime.calendar.listCalendars())).some(calendar=>calendar.id===profile.bookingCalendarId))throw new AppError(403,'Choose a writable calendar for this company.');
            const result=await observedAction(id,'calendar',`${item}:${action}`,()=>action==='book' ? runtime.booking.book(context,{...input,intakeAnswers:workspace.request(id,item).intakeAnswers || {}}) : runtime.booking.availability(context,input));
            return json(res,200,{...result,request:workspace.request(id,item)});
            });
          }
        }
      }
      const connectionMatch = /^\/api\/lines\/([a-f0-9-]{36})\/connection(?:\/(sync|disconnect|reconnect|writes))?$/.exec(path);
      if (connectionMatch) {
        const [,id,action]=connectionMatch;
        if (!action && req.method==='GET') return json(res,200,connections.status(id));
        if (req.method==='POST') {
          const input=await payload(req);
          return await locked(id,async()=>json(res,200,action==='sync' ? await observedAction(id,'customers',randomBytes(16).toString('hex'),()=>connections.sync(id,input)) : action==='disconnect' ? connections.disconnect(id,input) : action==='reconnect' ? await connections.reconnect(id,input) : action==='writes' ? await connections.configureWrites(id,input) : await connections.connect(id,input)));
        }
      }
      const excelMatch = /^\/api\/lines\/([a-f0-9-]{36})\/customers\/excel$/.exec(path);
      if (excelMatch && req.method==='POST') {
        const id=excelMatch[1],input=await payload(req,3*1024*1024);
        if (connections.row(id)) throw new AppError(409,'This line uses a connected source. Use a separate line for file imports.');
        if (typeof input.data!=='string' || input.data.length>2796204 || input.data.length%4!==0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.data)) throw new AppError(400,'Supply a base64 .xlsx workbook up to 2 MB.');
        const parsed=await parseExcelImport(Buffer.from(input.data,'base64'),{sheetName:input.sheetName});
        if (input.inspect===true) return json(res,200,{columns:parsed.columns,count:parsed.rows.length});
        return await locked(id,async()=>json(res,200,customers.import(id,{...input,format:'json',data:JSON.stringify(parsed.rows)},{maxBytes:2*1024*1024})));
      }
      const customerMatch = /^\/api\/lines\/([a-f0-9-]{36})\/customers(?:\/(inspect|import))?$/.exec(path);
      if (customerMatch) {
        const [,id,action] = customerMatch;
        store.line(id);
        if (!action && req.method === 'GET') {
          const overview=customers.overview(id,requestUrl.searchParams.get('reference') || '');
          if (connections.row(id)) { overview.connection=connections.status(id);overview.capabilities=['connected_read',...(overview.connection.writesEnabled ? ['update_allowed_source_fields'] : [])];overview.source='Connected source; operator preview contains the imported snapshot and confirmed changes. Verified telephone reads recheck the source.'; }
          return json(res,200,overview);
        }
        if (action === 'inspect' && req.method === 'POST') {
          const input=await payload(req), rows=parseCustomerImport(input.format,input.data);
          return json(res,200,{columns:[...new Set(rows.flatMap(row=>Object.keys(row)))],count:rows.length});
        }
        if (action === 'import' && req.method === 'POST') {
          if (connections.row(id)) throw new AppError(409,'This line uses a connected source. Use its reviewed initial sync or create a separate file-import line.');
          const input=await payload(req);return await locked(id,async()=>json(res,200,customers.import(id,input)));
        }
      }
      const demoMatch = /^\/api\/lines\/([a-f0-9-]{36})\/demo$/.exec(path);
      if (demoMatch && req.method === 'GET') return json(res, 200, demo.overview(demoMatch[1], requestUrl.searchParams.get('customerId') || ''));
      const brainMatch = /^\/api\/lines\/([a-f0-9-]{36})\/brain(?:\/(entries|observations|export)(?:\/([^/]+)(?:\/(history|dismiss))?)?)?$/.exec(path);
      if (brainMatch) {
        const [, id, resource, encodedItemId, action] = brainMatch;
        let itemId;
        try { itemId = encodedItemId === undefined ? undefined : decodeURIComponent(encodedItemId); } catch { throw new AppError(400, 'Invalid brain item ID.'); }
        if (itemId !== undefined && (!itemId || itemId.length > 200)) throw new AppError(400, 'Invalid brain item ID.');
        if (!resource && req.method === 'GET') return json(res, 200, brain.list(id, requestUrl.searchParams.get('query') || ''));
        if (resource === 'export' && !itemId && req.method === 'GET') {
          const document = brain.export(id);
          res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="switchboard-brain-${id}.md"`, 'Cache-Control': 'no-store' });
          return res.end(document);
        }
        if (resource === 'entries' && !action && ((!itemId && req.method === 'POST') || (itemId && req.method === 'PUT'))) {
          const input = await payload(req);
          return await locked(id, async () => json(res, itemId ? 200 : 201, brain.save(id, itemId, input)));
        }
        if (resource === 'entries' && itemId && action === 'history' && req.method === 'GET') return json(res, 200, { history: brain.history(id, itemId) });
        if (resource === 'observations' && itemId && action === 'dismiss' && req.method === 'POST') {
          const input = await payload(req);
          return await locked(id, async () => json(res, 200, { observation: brain.dismiss(id, itemId, input) }));
        }
      }
      const match = /^\/api\/lines\/([a-f0-9-]{36})(?:\/(prompt|prepare|web-call|activate|rollback))?$/.exec(path);
      if (match) {
        const [, id, action] = match;
        const {googleConnection,calendar}=calendarFor(store.line(id).companyId,store.line(id).bookingProvider);
        if (principal.role==='company' && ['prepare','web-call','activate','rollback'].includes(action)) throw new AppError(403,'Your operator tests and activates phone agents after reviewing the setup.');
        if (!action && req.method === 'PUT') {
          const input = await payload(req);
          if (principal.role==='company' && ['companyId','phoneNumber','demoDataset'].some(key=>input[key]!==undefined && input[key]!==store.line(id)[key])) throw new AppError(403,'Only your operator can change company ownership, demo data or telephone routing.');
          return await locked(id, async () => { connections.validateConfig(store.line(id),input);customers.validateConfig(store.line(id),input); return json(res,200,{line:store.update(id,input)}); });
        }
        if (action === 'prompt' && req.method === 'GET') {
          const line = store.line(id);
          return json(res, 200, { prompt: buildPrompt({ ...line, brain: brain.snapshot(id) }, { automaticTestNumber:line.companyId ? '' : sms.automaticTestNumber }), greeting: buildGreeting(line) });
        }
        if (action === 'rollback' && req.method === 'POST') {
          const input = await payload(req);
          requireProvider();
          return await locked(id, async () => {
            const line = store.line(id);
            if(['pending','uncertain'].includes(routing.get(id).operation?.status)) throw new AppError(409,'Check the unresolved routing change before changing the published agent.');
            const target = store.rollbackTarget(id, input);
            const profile = store.profileSnapshot(target.agentId);
            if (!webhookUrl || target.webhookUrl !== webhookUrl)
              throw new AppError(409, 'The previous version uses a different webhook. Prepare and activate the required settings instead.');
            const automaticSmsKey = profile.smsEnabled && !profile.companyId && sms.automaticTestNumber ? hash(sms.automaticTestNumber).toString('hex') : '';
            if ((target.automaticSmsKey || '') !== automaticSmsKey)
              throw new AppError(409, 'Automatic test SMS settings changed. Prepare and activate the required settings instead.');
            if ((profile.customerRecordsEnabled || profile.smsEnabled || profile.ownerAlertNumber || target.handoffNotes) && !smsSender.configured)
              throw new AppError(503, 'Connect the SMS sender before restoring this version.');
            if (profile.bookingEnabled || profile.approvedBookingEnabled) {
              if (!googleConnection.connected) throw new AppError(503, 'Connect Google Calendar before restoring this booking version.');
              if (profile.bookingEnabled && !(await calendar.listCalendars()).some(item => item.id === profile.bookingCalendarId))
                throw new AppError(400, 'The previous appointment calendar is no longer available.');
            }
            await provider.activate(target, { phoneNumber: line.live.phoneNumber, previousAgentId: line.live.agentId, restorePublished: true });
            return json(res, 200, { line: store.restoreLive(id, input) });
          });
        }
        if (['prepare', 'web-call', 'activate'].includes(action) && req.method === 'POST') {
          const input = await payload(req);
          requireProvider();
          return await locked(id, async () => {
            let line = store.line(id);
            store.checkRevision(line, input.revision);
            if (action === 'activate') {
              if(['pending','uncertain'].includes(routing.get(id).operation?.status)) throw new AppError(409,'Check the unresolved routing change before changing the published agent.');
              if (!webhookUrl) throw new AppError(400, 'Set PUBLIC_BASE_URL to your hosted HTTPS address before connecting a telephone number.');
              if (!line.phoneNumber) throw new AppError(400, 'Choose and save a phone number from your Retell account first.');
              if (line.ownerAlertNumber && !smsSender.configured) throw new AppError(503, 'Connect a Twilio SMS sender before activating a line with owner alerts, or clear the alert number.');
              if (store.lines().some(other => other.id !== id && (other.phoneNumber === line.phoneNumber || other.live?.phoneNumber === line.phoneNumber)))
                throw new AppError(409, 'This number is already assigned to a different line.');
            }
            if (action === 'web-call') {
              const now = Date.now();
              while (paidAttempts[0] < now - 60_000) paidAttempts.shift();
              if (paidAttempts.length >= 5) throw new AppError(429, 'Wait a minute before starting another voice test.');
              paidAttempts.push(now);
              // A separate test engine physically omits telephone transfer tools; a prompt alone cannot enforce this.
              if ((line.emailMode && line.emailMode!=='disabled') || line.customerRecordsEnabled || line.escalationPhone || line.bookingEnabled || line.approvedBookingEnabled || line.smsEnabled || line.customerUpdatesEnabled) {
                if (line.testPrepared?.revision !== line.revision || (line.testPrepared.webhookUrl || null) !== webhookUrl) {
                  const snapshot = brain.snapshot(id);
                  const testPrepared = await provider.prepare({ ...line, brain: snapshot, emailMode:'disabled', escalationPhone: '', customerRecordsEnabled:false, customerCreateEnabled:false, customerUpdatesEnabled: false, bookingEnabled: false, approvedBookingEnabled: false, smsEnabled: false }, { webhookUrl });
                  line = store.setPrepared(id, { ...testPrepared, brainRevision: snapshot.revision, brainEntryCount: snapshot.entries.length }, 'testPrepared', snapshot);
                }
                return json(res, 200, await provider.createWebCall(line.testPrepared, { lineId: id }));
              }
              line = await prepare(line);
              return json(res, 200, await provider.createWebCall(line.prepared, { lineId: id }));
            }
            line = await prepare(line);
            if (action === 'activate') {
              await provider.activate(line.prepared, { phoneNumber: line.phoneNumber, previousAgentId: line.live?.agentId });
              line = store.setLive(id);
            }
            return json(res, 200, { line });
          });
        }
      }
      if (req.method === 'GET' && staticFiles[path]) {
        const [file, type] = staticFiles[path];
        let contents;
        try { contents = await readFile(join(root, 'public', file)); }
        catch { throw new AppError(503, file === 'voice-client.js' ? 'Run npm run build to enable browser calls.' : 'App files are not ready.'); }
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' });
        return res.end(contents);
      }
      throw new AppError(404, 'Not found.');
    } catch (error) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
      json(res, status, { error: status === 500 ? 'Something went wrong. Your saved settings have not been discarded.' : error.message });
    }
  });
  server.requestTimeout = 35_000;
  server.headersTimeout = 15_000;
  server.on('listening', () => { operationNotifications.start(); email.start(); sms.start(); ownerAlerts.start(); handoffNotes.start(); });
  server.on('close', () => { operationNotifications.stop().catch(() => {}); email.stop().catch(() => {}); sms.stop().catch(() => {}); ownerAlerts.stop().catch(() => {}); handoffNotes.stop().catch(() => {}); });
  return { server, store, brain, demo, customers, connections, workspace, routing, operations, operationNotifications, privacy, accounts, mfa, calendarFor, host, sms, email, mailboxFor, ownerAlerts, handoffNotes };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createApp();
  const port = Number(process.env.PORT || 4318);
  app.server.listen(port, app.host, () => console.log(`Switchboard is running at http://${app.host}:${port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.operationNotifications.stop(); await app.email.stop(); await app.sms.stop(); await app.ownerAlerts.stop(); await app.handoffNotes.stop(); app.server.close(() => { app.store.close(); process.exit(0); }); });
}
