import {createHash} from 'node:crypto';
import {Outbox, supportedNumber} from './sms.mjs';
import {AppError} from './validation.mjs';

const key = value => createHash('sha256').update(value).digest('hex');
const parse = row => row ? JSON.parse(row.value) : null;

// One SMS per unresolved incident or callback deadline, never a retry of a customer action.
export class OperationNotifications extends Outbox {
  constructor({store, operations, workspace, sender, baseUrl='', now=Date.now}) {
    super({db:store.db,sender,now,table:'operation_notification_outbox',linkedToCall:false});
    Object.assign(this,{store,operations,workspace,baseUrl});
    this.db.exec('CREATE TABLE IF NOT EXISTS operation_notification_settings (line_id TEXT PRIMARY KEY REFERENCES lines(id),value TEXT NOT NULL)');
    this.lastScanAt=null;this.scanFailed=false;
  }
  settings(lineId) {
    this.store.line(lineId);
    return parse(this.db.prepare('SELECT value FROM operation_notification_settings WHERE line_id=?').get(lineId)) || {enabled:false,version:0,assignee:'',callbackMinutes:60};
  }
  configure(lineId,input,actorId) {
    const line=this.store.line(lineId),old=this.settings(lineId);
    if(!input || input.version!==old.version)throw new AppError(409,'Alert settings changed. Reload before saving.');
    if(typeof input.enabled!=='boolean' || typeof input.assignee!=='string' || input.assignee.length>80 || /[\u0000-\u001f\u007f]/.test(input.assignee) || !Number.isInteger(input.callbackMinutes) || input.callbackMinutes<5 || input.callbackMinutes>1440)
      throw new AppError(400,'Choose a team owner and a callback deadline between 5 and 1440 minutes.');
    if(input.enabled && (!input.assignee.trim() || !supportedNumber(line.ownerAlertNumber || '') || !this.sender.configured))
      throw new AppError(400,'Set the business owner alert mobile and connect SMS before enabling notifications. A callback owner is required.');
    const value={enabled:input.enabled,assignee:input.assignee.trim(),callbackMinutes:input.callbackMinutes,version:old.version+1,actorId,updatedAt:new Date(this.now()).toISOString()};
    this.db.prepare('INSERT INTO operation_notification_settings VALUES(?,?) ON CONFLICT(line_id) DO UPDATE SET value=excluded.value').run(lineId,JSON.stringify(value));
    return this.status(lineId);
  }
  status(lineId) {
    const settings=this.settings(lineId),line=this.store.line(lineId);
    const recent=this.db.prepare("SELECT value FROM operation_notification_outbox WHERE json_extract(value,'$.lineId')=? ORDER BY rowid DESC LIMIT 20").all(lineId).map(parse)
      .map(({callId,kind,status,reason,createdAt,updatedAt})=>({id:callId,kind,status,reason,createdAt,updatedAt}));
    return {settings,recipient:line.ownerAlertNumber || '',senderConfigured:this.sender.configured,lastScanAt:this.lastScanAt,scanFailed:this.scanFailed,recent};
  }
  test(lineId,input) {
    const line=this.store.line(lineId),settings=this.settings(lineId);
    if(!input || !/^[a-f0-9-]{36}$/.test(input.operationId || ''))throw new AppError(400,'A test request reference is required.');
    if(input.version!==settings.version)throw new AppError(409,'Alert settings changed. Reload before testing.');
    if(!settings.enabled || !supportedNumber(line.ownerAlertNumber || '') || !this.sender.configured)throw new AppError(400,'Save and enable notification settings before testing.');
    const id=key(`test:${lineId}:${input.operationId}`);
    if(this.get(id))return this.status(lineId);
    const recent=this.db.prepare("SELECT 1 FROM operation_notification_outbox WHERE json_extract(value,'$.lineId')=? AND json_extract(value,'$.kind')='test' AND json_extract(value,'$.createdAt')>? LIMIT 1").get(lineId,new Date(this.now()-15*60000).toISOString());
    if(recent)throw new AppError(429,'A test was already queued within the last 15 minutes. Check its delivery status.');
    this.enqueue(line,settings,{id,kind:'test'});
    return this.status(lineId);
  }
  enqueue(line,settings,{id,kind,alertId,episode,requestId,dueAt}) {
    if(this.get(id))return;
    const now=new Date(this.now()).toISOString();
    const message=kind==='test' ? 'TEST: Your business alert connection is being tested. No customer action is required.' : kind==='failure' ? 'A business action needs review. Check Routing & alerts and the callback queue.' : 'A callback is overdue. Check the callback queue and record the outcome.';
    this.insert({callId:id,lineId:line.id,kind,alertId,episode,requestId,dueAt,status:'pending',to:line.ownerAlertNumber,
      body:`Switchboard: ${message}\nLine reference: ${line.id}.${this.baseUrl ? '\n'+this.baseUrl+'/' : ''}\nReply STOP to unsubscribe.`,
      reason:'Waiting to notify the business.',providerId:null,settingsVersion:settings.version,createdAt:now,updatedAt:now,expiresAt:new Date(this.now()+3600000).toISOString()});
  }
  beforeSend(item) {
    let line,settings;
    try {line=this.store.line(item.lineId);settings=this.settings(item.lineId);} catch {return 'Phone line no longer available.';}
    if(!settings.enabled || settings.version!==item.settingsVersion || line.ownerAlertNumber!==item.to || !supportedNumber(item.to))return 'Notification settings changed. Queued text cancelled.';
    if(item.kind==='failure') {
      const row=parse(this.db.prepare('SELECT value FROM operation_alerts WHERE id=? AND line_id=?').get(item.alertId,item.lineId));
      if(!row || row.status!=='open' || (row.episode || row.id)!==item.episode)return 'The incident has been reviewed or superseded.';
    } else if(item.kind!=='test') {
      const row=parse(this.db.prepare('SELECT value FROM workspace_requests WHERE id=? AND line_id=?').get(item.requestId,item.lineId));
      if(!row || row.callbackStatus!=='pending' || row.callbackDueAt!==item.dueAt || Date.parse(row.callbackDueAt)>=this.now())return 'The callback is completed, rescheduled or no longer overdue.';
    }
    const recent=this.db.prepare("SELECT count(*) n FROM operation_notification_outbox WHERE json_extract(value,'$.lineId')=? AND json_extract(value,'$.attemptedAt')>?").get(item.lineId,this.now()-15*60000).n;
    if(recent>=3)return this.now()+60000;
    item.attemptedAt=this.now();
    return '';
  }
  scan() {
    let failed=false;
    for(const line of this.store.lines()) {
      try {
      // Discovery must run even with notifications disabled; the dashboard is not a worker.
      this.operations.refreshOutboxes(line.id);
      const settings=this.settings(line.id);
      if(!settings.enabled)continue;
      try {this.workspace.triageCallbacks(line.id,settings,this.now());} catch(error) {if(error.status!==409)throw error;}
      for(const alert of this.operations.list(line.id)) {
        if(alert.status!=='open')continue;
        const episode=alert.episode || alert.id;
        this.enqueue(line,settings,{id:key(`failure:${line.id}:${episode}`),kind:'failure',alertId:alert.id,episode});
      }
      // Query all overdue callbacks rather than the UI's first 100 entries.
      const overdue=this.db.prepare("SELECT id,value FROM workspace_requests WHERE line_id=? AND json_extract(value,'$.callbackStatus')='pending' AND json_extract(value,'$.callbackDueAt')!=''").all(line.id);
      for(const row of overdue) {
        const request=parse(row),dueAt=request.callbackDueAt;
        if(Date.parse(dueAt)<this.now())this.enqueue(line,settings,{id:key(`callback:${line.id}:${row.id}:${dueAt}`),kind:'overdue',requestId:row.id,dueAt});
      }
      } catch {failed=true;}
    }
    this.lastScanAt=new Date(this.now()).toISOString();this.scanFailed=failed;
  }
  async process() {
    try {this.scan();} catch {this.scanFailed=true;return;}
    await super.process();
  }
  start() {
    if(this.timer)return;
    this.stopped=false;
    // Scan even without a sender, so failures remain visible and late configuration works.
    this.run().catch(()=>{this.scanFailed=true;});
    this.timer=setInterval(()=>{this.run().catch(()=>{this.scanFailed=true;});},15000);
    this.timer.unref();
  }
}
