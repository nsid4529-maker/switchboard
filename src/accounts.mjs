import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AppError } from './validation.mjs';

const derive = promisify(scrypt), digest = value => createHash('sha256').update(value).digest('hex');
const emailAddress = value => typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value.trim().toLowerCase() : '';
const tokenValue = token => typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
const kdfOptions = {N:32768,r:8,p:3,maxmem:64*1024*1024};

export class Accounts {
  constructor(store, {now = Date.now} = {}) {
    this.store=store; this.db=store.db; this.now=now; this.hashing=0;
    this.db.exec(`CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS company_users (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id), email TEXT NOT NULL UNIQUE, password TEXT);
      CREATE TABLE IF NOT EXISTS company_invites (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE REFERENCES company_users(id), expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS company_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES company_users(id), expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS company_login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);`);
    if(!this.db.prepare('PRAGMA table_info(company_sessions)').all().some(column=>column.name==='mfa_verified')) this.db.exec('ALTER TABLE company_sessions ADD COLUMN mfa_verified INTEGER NOT NULL DEFAULT 0');
  }
  list() {
    return this.db.prepare('SELECT c.id,c.name,u.email,CASE WHEN u.password IS NULL THEN 0 ELSE 1 END AS active FROM companies c JOIN company_users u ON u.company_id=c.id ORDER BY c.created DESC').all();
  }
  company(id) {
    const row=this.db.prepare('SELECT id,name FROM companies WHERE id=?').get(id);
    if (!row) throw new AppError(404,'Company not found.');
    return row;
  }
  create({companyName,email}) {
    if (typeof companyName !== 'string' || !companyName.trim() || companyName.length>120 || /[\u0000-\u001f]/.test(companyName) || !emailAddress(email)) throw new AppError(400,'Enter a company name and a valid owner email.');
    const normalized=emailAddress(email);
    if (this.db.prepare('SELECT 1 FROM company_users WHERE email=?').get(normalized)) throw new AppError(409,'That email already has a company account.');
    if (this.list().length>=100) throw new AppError(400,'This prototype supports up to 100 companies.');
    const id=randomUUID(),userId=randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO companies VALUES(?,?,?)').run(id,companyName.trim(),this.now());
      this.db.prepare('INSERT INTO company_users VALUES(?,?,?,NULL)').run(userId,id,normalized);
      const line=this.store.create({name:`${companyName.trim().slice(0,55)} · receptionist`,businessName:companyName.trim(),workflow:'receptionist'},id);
      const invite=this.invite(id);
      this.db.exec('COMMIT');
      return {company:{id,name:companyName.trim(),email:normalized},line, ...invite};
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
  }
  invite(companyId) {
    this.company(companyId);
    const user=this.db.prepare('SELECT id FROM company_users WHERE company_id=?').get(companyId);
    const token=randomBytes(32).toString('hex'),expires=this.now()+24*3600000;
    this.db.prepare('DELETE FROM company_invites WHERE user_id=?').run(user.id);
    this.db.prepare('INSERT INTO company_invites VALUES(?,?,?)').run(digest(token),user.id,expires);
    return {token,expiresAt:new Date(expires).toISOString()};
  }
  reviewInvite(token) {
    if (!tokenValue(token)) throw new AppError(403,'This setup link is invalid or expired. Ask your operator for a new link.');
    const row=this.db.prepare('SELECT i.user_id,u.company_id,u.email,c.name,i.expires FROM company_invites i JOIN company_users u ON u.id=i.user_id JOIN companies c ON c.id=u.company_id WHERE i.token_hash=?').get(digest(token));
    if (!row || row.expires<=this.now()) throw new AppError(403,'This setup link is invalid or expired. Ask your operator for a new link.');
    return row;
  }
  async passwordHash(password,salt=randomBytes(16).toString('hex')) {
    if (this.hashing>=4) throw new AppError(429,'Too many sign-in requests. Try again shortly.');
    this.hashing++;
    try {const key=await derive(password,salt,64,kdfOptions);return `${salt}:${key.toString('hex')}`;}
    finally {this.hashing--;}
  }
  async redeem(token,password) {
    const invite=this.reviewInvite(token);
    if (typeof password !== 'string' || password.length<16 || password.length>256) throw new AppError(400,'Choose a password or passphrase with 16–256 characters.');
    const hashed=await this.passwordHash(password);
    // Recheck after the asynchronous KDF: only one use may win, and reset links replace old links.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.reviewInvite(token);
      this.db.prepare('DELETE FROM company_invites WHERE token_hash=?').run(digest(token));
      this.db.prepare('UPDATE company_users SET password=? WHERE id=?').run(hashed,invite.user_id);
      this.db.prepare('DELETE FROM company_sessions WHERE user_id=?').run(invite.user_id);
      const session=this.newSession(invite.user_id);
      this.db.exec('COMMIT'); return session;
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
  }
  throttle(key,limit) {
    this.db.prepare('DELETE FROM company_login_attempts WHERE expires<=?').run(this.now());
    const id=digest(key),row=this.db.prepare('SELECT count FROM company_login_attempts WHERE key=?').get(id);
    if (row?.count>=limit) throw new AppError(429,'Too many sign-in attempts. Try again in 15 minutes.');
    this.db.prepare('INSERT INTO company_login_attempts VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1').run(id,this.now()+900000);
  }
  async login(email,password,address='') {
    const normalized=emailAddress(email);
    this.throttle('network:'+address,100); this.throttle('email:'+normalized,10);
    if (!normalized || typeof password !== 'string' || password.length>256) throw new AppError(401,'Incorrect email or password.');
    const user=this.db.prepare('SELECT id,password FROM company_users WHERE email=?').get(normalized);
    const [salt,expected]=(user?.password || `${'0'.repeat(32)}:${'0'.repeat(128)}`).split(':');
    const actual=(await this.passwordHash(password,salt)).split(':')[1];
    if (!user?.password || this.db.prepare('SELECT password FROM company_users WHERE id=?').get(user.id)?.password !== user.password || !timingSafeEqual(Buffer.from(actual,'hex'),Buffer.from(expected,'hex'))) throw new AppError(401,'Incorrect email or password.');
    this.db.prepare('DELETE FROM company_login_attempts WHERE key=?').run(digest('email:'+normalized));
    return this.newSession(user.id);
  }
  newSession(userId,mfaVerified=false) {
    this.db.prepare('DELETE FROM company_sessions WHERE expires<=?').run(this.now());
    const token=randomBytes(32).toString('hex');
    this.db.prepare('INSERT INTO company_sessions(token_hash,user_id,expires,mfa_verified) VALUES(?,?,?,?)').run(digest(token),userId,this.now()+12*3600000,Number(mfaVerified));
    return token;
  }
  session(token) {
    if (!tokenValue(token)) return null;
    const row=this.db.prepare('SELECT u.id,u.company_id,u.email,c.name,s.mfa_verified FROM company_sessions s JOIN company_users u ON u.id=s.user_id JOIN companies c ON c.id=u.company_id WHERE s.token_hash=? AND s.expires>?').get(digest(token),this.now());
    return row ? {role:'company',userId:row.id,companyId:row.company_id,companyName:row.name,email:row.email,mfaVerified:Boolean(row.mfa_verified)} : null;
  }
  passwordVersion(userId) {return this.db.prepare('SELECT password FROM company_users WHERE id=?').get(userId)?.password;}
  revokeUser(userId) {this.db.prepare('DELETE FROM company_sessions WHERE user_id=?').run(userId);}
  logout(token) { if (tokenValue(token)) this.db.prepare('DELETE FROM company_sessions WHERE token_hash=?').run(digest(token)); }
  canAccess(principal,line) {return principal?.role==='admin' || Boolean(principal?.companyId && line.companyId===principal.companyId);}
  requireLine(principal,id) {const line=this.store.line(id);if (!this.canAccess(principal,line)) throw new AppError(404,'Phone line not found.');return line;}
  visibleLines(principal) {return this.store.lines().filter(line=>this.canAccess(principal,line));}
}
