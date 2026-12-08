import { randomBytes, createHash, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { AppError } from './validation.mjs';

export const googleScopes = ['calendar.events', 'calendar.freebusy', 'calendar.calendarlist.readonly'].map(scope => `https://www.googleapis.com/auth/${scope}`);

export class GoogleConnection {
  constructor({ db, clientId = '', clientSecret = '', redirectUri, scope = 'legacy', fetchImpl = fetch, provider = 'google', service = 'calendar' }) {
    Object.assign(this, { db, clientId, clientSecret, redirectUri, scope, fetch: fetchImpl });
    if(!['google','microsoft'].includes(provider)) throw new Error('Unsupported calendar provider.');
    if (!['calendar','email'].includes(service)) throw new Error('Unsupported connection service.');
    this.provider=provider; this.service=service; this.product=service==='email' ? 'Email' : 'Calendar'; this.tablePrefix=provider+(service==='email' ? '_mail' : '');
    this.label=provider==='google' ? 'Google' : 'Microsoft';
    this.scopes=service==='email' ? (provider==='google' ? ['https://www.googleapis.com/auth/gmail.send'] : ['https://graph.microsoft.com/Mail.Send']) : provider==='google' ? googleScopes : ['https://graph.microsoft.com/Calendars.ReadWrite'];
    this.tokenUrl=provider==='google' ? 'https://oauth2.googleapis.com/token' : 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
    this.pending = new Map();
    this.generation = 0;
    db.exec(`CREATE TABLE IF NOT EXISTS ${this.tablePrefix}_company_connections (company_id TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS ${this.tablePrefix}_connection (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)`);
  }
  get configured() { return Boolean(this.clientId && this.clientSecret && this.redirectUri); }
  get connected() { return this.configured && Boolean(this.saved()); }
  get bindingId() { return this.service==='email' && this.saved() ? JSON.parse(this.saved().value).bindingId : null; }
  saved() { return this.scope === 'legacy' ? this.db.prepare(`SELECT value FROM ${this.tablePrefix}_connection WHERE id=1`).get() : this.db.prepare(`SELECT value FROM ${this.tablePrefix}_company_connections WHERE company_id=?`).get(this.scope); }
  key() { return createHash('sha256').update(this.service==='email' ? 'switchboard-email\0' : '').update(`${this.provider==='google' ? 'switchboard-calendar' : 'switchboard-microsoft-calendar'}\0${this.clientId}\0${this.clientSecret}${this.scope === 'legacy' ? '' : '\0'+this.scope}`).digest(); }
  refreshToken() {
    if (!this.connected) throw new AppError(503, `Connect ${this.label} ${this.product} in Connection first.`);
    try {
      const sealed = JSON.parse(this.saved().value);
      const decipher = createDecipheriv('aes-256-gcm', this.key(), Buffer.from(sealed.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString();
    } catch { throw new AppError(503, `Reconnect ${this.label} ${this.product} after the server credential change.`); }
  }
  disconnect() {
    this.generation++;
    if (this.scope === 'legacy') this.db.prepare(`DELETE FROM ${this.tablePrefix}_connection WHERE id=1`).run();
    else this.db.prepare(`DELETE FROM ${this.tablePrefix}_company_connections WHERE company_id=?`).run(this.scope);
    this.pending.clear();
  }
  begin(session) {
    if (!this.configured) throw new AppError(503, `Set ${this.provider.toUpperCase()}_CLIENT_ID and ${this.provider.toUpperCase()}_CLIENT_SECRET on the server first.`);
    if (this.connected) throw new AppError(409, `${this.label} ${this.product} is already connected. Account replacement is not supported in this prototype.`);
    for (const [key, value] of this.pending) if (value.expires < Date.now()) this.pending.delete(key);
    if (this.pending.size >= 20) throw new AppError(429, 'Too many pending connections. Try again in ten minutes.');
    const state = randomBytes(32).toString('hex');
    const verifier = randomBytes(32).toString('base64url');
    this.pending.set(state, { session, verifier, expires: Date.now() + 600000 });
    const url = new URL(this.provider==='google' ? 'https://accounts.google.com/o/oauth2/v2/auth' : 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    url.search = new URLSearchParams({ client_id: this.clientId, redirect_uri: this.redirectUri, response_type: 'code', scope: [...this.scopes,...(this.provider==='microsoft' ? ['offline_access'] : [])].join(' '), ...(this.provider==='google' ? {access_type:'offline'} : {}), prompt: 'consent', state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    return { url: url.href, state };
  }
  async finish({ state, cookie, code, sessionValid }) {
    const pending = typeof state === 'string' && this.pending.get(state);
    if (!pending || pending.expires < Date.now() || typeof cookie !== 'string' || !/^[a-f0-9]{64}$/.test(cookie) || cookie.length !== state.length || !timingSafeEqual(Buffer.from(cookie), Buffer.from(state)) || !sessionValid(pending.session)) throw new AppError(403, `${this.label} connection expired or did not start in this browser. Start again in Connection.`);
    this.pending.delete(state);
    if (this.connected) throw new AppError(409, `${this.label} ${this.product} is already connected.`);
    if (typeof code !== 'string' || !code || code.length > 4096) throw new AppError(400, `${this.label} connection was not approved. Start again when ready.`);
    const generation=this.generation;
    let data;
    try {
      const response = await this.fetch(this.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, code, redirect_uri: this.redirectUri, grant_type: 'authorization_code', code_verifier: pending.verifier }), signal: AbortSignal.timeout(10000), redirect: 'error' });
      data = await response.json();
      if (!response.ok) {
        const reason = ['invalid_client','unauthorized_client','invalid_grant','redirect_uri_mismatch'].includes(data?.error) ? data.error : 'provider_error';
        throw new AppError(502, `${this.label} authorization failed (${reason}). Start again in Connection; check the OAuth client settings if it persists.`);
      }
    } catch (error) { if (error instanceof AppError) throw error; throw new AppError(502, `${this.label} could not complete the connection. Start again in Connection.`); }
    if (generation !== this.generation || !sessionValid(pending.session)) throw new AppError(403,`${this.product} connection cancelled or sign-in expired. Start again.`);
    if (this.connected) throw new AppError(409,`${this.label} ${this.product} is already connected.`);
    const granted = new Set(typeof data?.scope === 'string' ? data.scope.split(' ') : []);
    if (!this.scopes.every(scope => granted.has(scope) || (this.provider==='microsoft' && granted.has(scope.replace('https://graph.microsoft.com/','')))) || typeof data.refresh_token !== 'string' || !data.refresh_token || data.refresh_token.length > 8192) throw new AppError(400, `Approve all requested ${this.product} permissions to connect this service.`);
    this.storeRefreshToken(data.refresh_token);
  }
  storeRefreshToken(token) {
    if(typeof token!=='string' || !token || token.length>8192)throw new AppError(502,'Invalid calendar refresh token.');
    // The token is encrypted at rest with the server OAuth secret, never sent to the browser.
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    const sealed=JSON.stringify({iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:encrypted.toString('base64'),...(this.service==='email'?{bindingId:this.bindingId || randomBytes(16).toString('hex')}:{})});
    if (this.scope === 'legacy') this.db.prepare(`INSERT INTO ${this.tablePrefix}_connection(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value`).run(sealed);
    else this.db.prepare(`INSERT INTO ${this.tablePrefix}_company_connections(company_id,value) VALUES(?,?) ON CONFLICT(company_id) DO UPDATE SET value=excluded.value`).run(this.scope,sealed);
  }
}
