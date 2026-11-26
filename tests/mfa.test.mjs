import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Accounts } from '../src/accounts.mjs';
import { Mfa, totp, base32 } from '../src/mfa.mjs';

const key='ab'.repeat(32);
function fixture(t) {
  const store=new Store(':memory:'), accounts=new Accounts(store);let now=1800000000000;
  const mfa=new Mfa({db:store.db,encryptionKey:key,now:()=>now,throttle:(...args)=>accounts.throttle(...args)});
  t.after(()=>store.close());
  function secret(subject) {const row=store.db.prepare('SELECT secret FROM mfa_pending WHERE subject=?').get(subject);return mfa.decrypt(subject,row.secret);}
  return {store,mfa,secret,code:bytes=>totp(bytes,Math.floor(now/30000)),advance:()=>now+=30000};
}
test('TOTP matches all SHA-1 RFC 6238 vectors and Base32 matches RFC 4648 examples',()=>{
  const secret=Buffer.from('12345678901234567890');
  for(const [seconds,code] of [[59,'94287082'],[1111111109,'07081804'],[1111111111,'14050471'],[1234567890,'89005924'],[2000000000,'69279037'],[20000000000,'65353130']]) {
    assert.equal(totp(secret,Math.floor(seconds/30),8),code);
    assert.equal(totp(secret,Math.floor(seconds/30)),code.slice(-6));
  }
  for(const [input,output] of [['f','MY'],['fo','MZXQ'],['foo','MZXW6'],['foob','MZXW6YQ'],['fooba','MZXW6YTB'],['foobar','MZXW6YTBOI']]) assert.equal(base32(Buffer.from(input)),output);
});
test('enrollment is session-bound, encrypted and proven before activation; codes cannot be replayed',t=>{
  const f=fixture(t),{mfa,store}=f, setup=mfa.begin('owner-a','session-a'),secret=f.secret('owner-a');
  assert.equal(setup.manualKey,base32(secret));assert.equal(mfa.status('owner-a').enabled,false);
  const row=store.db.prepare('SELECT * FROM mfa_pending').get();assert.ok(!JSON.stringify(row).includes(secret.toString('hex')));
  assert.throws(()=>mfa.decrypt('owner-b',row.secret),e=>e.status===503);
  assert.throws(()=>mfa.confirm('owner-a','session-b',f.code(secret)),e=>e.status===403);
  const codes=mfa.confirm('owner-a','session-a',f.code(secret));assert.equal(codes.length,10);
  assert.equal(mfa.status('owner-a').enabled,true);
  assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM mfa_recovery').all()).includes(codes[0]));
  assert.throws(()=>mfa.begin('owner-a','session-a'),e=>e.status===409);
  let challenge=mfa.challenge('owner-a','password-version');
  assert.throws(()=>mfa.finish(challenge,f.code(secret),()=> 'password-version','local'),e=>e.status===400);
  f.advance();assert.equal(mfa.finish(challenge,f.code(secret),()=> 'password-version','local'),'owner-a');
  assert.throws(()=>mfa.finish(challenge,codes[0],()=> 'password-version','local'),e=>e.status===401);
  challenge=mfa.challenge('owner-a','password-version');assert.equal(mfa.finish(challenge,codes[0],()=> 'password-version','local'),'owner-a');
  assert.equal(mfa.status('owner-a').recoveryCodesRemaining,9);
  challenge=mfa.challenge('owner-a','password-version');assert.throws(()=>mfa.finish(challenge,codes[0],()=> 'password-version','local'),e=>e.status===400);
  assert.throws(()=>mfa.finish(challenge,codes[1],()=> 'changed-password','local'),e=>e.status===401);
});
test('missing keys fail closed; challenges expire and attempt limits survive new challenges',t=>{
  const f=fixture(t),{mfa,store}=f;
  const unavailable=new Mfa({db:store.db,throttle:()=>{}});assert.throws(()=>unavailable.begin('a','s'),e=>e.status===503);
  mfa.begin('a','s');const secret=f.secret('a'),codes=mfa.confirm('a','s',f.code(secret));
  const expired=mfa.challenge('a','version');for(let i=0;i<11;i++)f.advance();
  assert.throws(()=>mfa.finish(expired,codes[0],()=> 'version','n'),e=>e.status===401);
  for(let i=0;i<9;i++) assert.throws(()=>mfa.finish(mfa.challenge('a','version'),'bad',()=> 'version','n'),e=>e.status===400);
  assert.throws(()=>mfa.finish(mfa.challenge('a','version'),codes[0],()=> 'version','n'),e=>e.status===429);
});
