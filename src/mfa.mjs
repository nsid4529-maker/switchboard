import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from './validation.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(bytes) {
  let bits=0, value=0, result='';
  for (const byte of bytes) {
    value=(value<<8)|byte; bits+=8;
    while(bits>=5) {bits-=5;result+=alphabet[(value>>>bits)&31];}
  }
  if(bits) result+=alphabet[(value<<(5-bits))&31];
  return result;
}
// RFC 6238, SHA-1, 30-second steps; Microsoft Authenticator's standard six-digit mode.
export function totp(secret, step, digits=6) {
  const counter=Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const mac=createHmac('sha1',secret).update(counter).digest(), offset=mac[19]&15;
  return String((mac.readUInt32BE(offset)&0x7fffffff)%10**digits).padStart(digits,'0');
}

export class Mfa {
  constructor({db,encryptionKey='',now=Date.now,throttle}) {
    Object.assign(this,{db,now,throttle});
    this.key=/^[a-f0-9]{64}$/i.test(encryptionKey) ? Buffer.from(encryptionKey,'hex') : null;
    db.exec(`CREATE TABLE IF NOT EXISTS account_mfa (subject TEXT PRIMARY KEY, secret TEXT NOT NULL, last_step INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mfa_pending (subject TEXT PRIMARY KEY, secret TEXT NOT NULL, expires INTEGER NOT NULL, session_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mfa_recovery (subject TEXT NOT NULL, code_hash TEXT NOT NULL, PRIMARY KEY(subject,code_hash));
      CREATE TABLE IF NOT EXISTS mfa_challenges (token_hash TEXT PRIMARY KEY, subject TEXT NOT NULL, password_version TEXT NOT NULL, expires INTEGER NOT NULL);`);
  }
  status(subject) {return {configured:Boolean(this.key),enabled:Boolean(this.db.prepare('SELECT 1 FROM account_mfa WHERE subject=?').get(subject)),recoveryCodesRemaining:this.db.prepare('SELECT count(*) AS n FROM mfa_recovery WHERE subject=?').get(subject).n};}
  encrypt(subject,secret) {
    if(!this.key) throw new AppError(503,'The operator must configure ACCOUNT_ENCRYPTION_KEY before authenticator setup.');
    const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',this.key,iv);
    cipher.setAAD(Buffer.from('switchboard:mfa:'+subject));
    const ciphertext=Buffer.concat([cipher.update(secret),cipher.final()]);
    return [iv,cipher.getAuthTag(),ciphertext].map(b=>b.toString('hex')).join(':');
  }
  decrypt(subject,value) {
    try {
      const [iv,tag,data]=value.split(':').map(v=>Buffer.from(v,'hex'));
      const decipher=createDecipheriv('aes-256-gcm',this.key,iv);decipher.setAAD(Buffer.from('switchboard:mfa:'+subject));decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data),decipher.final()]);
    } catch {throw new AppError(503,'Authenticator storage is unavailable. Ask the operator to check the encryption key.');}
  }
  begin(subject,session) {
    if(this.status(subject).enabled) throw new AppError(409,'An authenticator is already enabled.');
    this.throttle('mfa-setup:'+subject,5);
    this.db.prepare('DELETE FROM mfa_pending WHERE expires<=?').run(this.now());
    const secret=randomBytes(20), expires=this.now()+600000;
    this.db.prepare('INSERT OR REPLACE INTO mfa_pending VALUES(?,?,?,?)').run(subject,this.encrypt(subject,secret),expires,hash(session));
    return {manualKey:base32(secret),expiresAt:new Date(expires).toISOString()};
  }
  matchingStep(secret,code,lastStep=-1) {
    if(typeof code!=='string' || !/^\d{6}$/.test(code)) return null;
    const current=Math.floor(this.now()/30000);
    for(const step of [current,current-1,current+1]) if(step>lastStep && step>=0 && timingSafeEqual(Buffer.from(code),Buffer.from(totp(secret,step)))) return step;
    return null;
  }
  confirm(subject,session,code) {
    this.throttle('mfa-code:'+subject,10);
    const pending=this.db.prepare('SELECT * FROM mfa_pending WHERE subject=?').get(subject);
    if(!pending || pending.expires<=this.now() || pending.session_hash!==hash(session) || this.status(subject).enabled) throw new AppError(403,'Setup expired. Start authenticator setup again.');
    const step=this.matchingStep(this.decrypt(subject,pending.secret),code);
    if(step===null) throw new AppError(400,'Incorrect or expired authenticator code.');
    const codes=Array.from({length:10},()=>randomBytes(10).toString('hex'));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO account_mfa VALUES(?,?,?)').run(subject,pending.secret,step);
      for(const code of codes) this.db.prepare('INSERT INTO mfa_recovery VALUES(?,?)').run(subject,hash(code));
      this.db.prepare('DELETE FROM mfa_pending WHERE subject=?').run(subject);
      this.db.prepare('DELETE FROM mfa_challenges WHERE subject=?').run(subject);
      this.db.exec('COMMIT');
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
    return codes;
  }
  challenge(subject,passwordVersion) {
    this.db.prepare('DELETE FROM mfa_challenges WHERE expires<=? OR subject=?').run(this.now(),subject);
    const token=randomBytes(32).toString('hex');
    this.db.prepare('INSERT INTO mfa_challenges VALUES(?,?,?,?)').run(hash(token),subject,hash(passwordVersion),this.now()+300000);
    return token;
  }
  finish(token,code,passwordVersion,address) {
    this.throttle('mfa-network:'+address,100);
    if(typeof token!=='string' || !/^[a-f0-9]{64}$/.test(token)) throw new AppError(401,'Sign in again to request a new code check.');
    const challenge=this.db.prepare('SELECT * FROM mfa_challenges WHERE token_hash=?').get(hash(token));
    if(!challenge || challenge.expires<=this.now() || challenge.password_version!==hash(passwordVersion(challenge.subject) || '')) throw new AppError(401,'Sign in again to request a new code check.');
    this.throttle('mfa-code:'+challenge.subject,10);
    const factor=this.db.prepare('SELECT * FROM account_mfa WHERE subject=?').get(challenge.subject);
    if(!factor) throw new AppError(401,'Sign in again.');
    let valid=false;
    if(typeof code==='string' && /^[a-f0-9]{20}$/.test(code)) {
      valid=this.db.prepare('DELETE FROM mfa_recovery WHERE subject=? AND code_hash=?').run(challenge.subject,hash(code)).changes===1;
    } else {
      const step=this.matchingStep(this.decrypt(challenge.subject,factor.secret),code,factor.last_step);
      if(step!==null) valid=this.db.prepare('UPDATE account_mfa SET last_step=? WHERE subject=? AND last_step<?').run(step,challenge.subject,step).changes===1;
    }
    if(!valid) throw new AppError(400,'Incorrect, expired or already used code. Wait for a fresh code or use a recovery code.');
    this.db.prepare('DELETE FROM mfa_challenges WHERE subject=?').run(challenge.subject);
    return challenge.subject;
  }
}
