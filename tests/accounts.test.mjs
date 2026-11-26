import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Accounts } from '../src/accounts.mjs';
const password='a fictional secure passphrase';
function fixture(t) {const store=new Store(':memory:');t.after(()=>store.close());let clock=Date.now();const accounts=new Accounts(store,{now:()=>clock});return {store,accounts,advance:ms=>{clock+=ms;}};}
test('company invites create only owned drafts and store hashes, never credentials',async t=>{
 const {store,accounts}=fixture(t),created=accounts.create({companyName:'Example Company',email:'OWNER@example.test'});
 assert.equal(created.line.companyId,created.company.id);assert.equal(created.line.live,null);assert.equal(created.line.phoneNumber,'');
 assert.equal(accounts.reviewInvite(created.token).email,'owner@example.test');
 const cookie=await accounts.redeem(created.token,password),principal=accounts.session(cookie);
 assert.equal(principal.companyId,created.company.id);assert.deepEqual(accounts.visibleLines(principal).map(l=>l.id),[created.line.id]);
 assert.throws(()=>accounts.requireLine(principal,store.lines()[0].id),e=>e.status===404);
 assert.throws(()=>accounts.reviewInvite(created.token),e=>e.status===403);
 assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM company_users').all()).includes(password));
 assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM company_sessions').all()).includes(cookie));
 assert.ok(!JSON.stringify(accounts.list()).includes('password'));
 assert.ok(accounts.session(await accounts.login('OWNER@example.test',password)));
 assert.throws(()=>accounts.create({companyName:'Duplicate',email:'owner@example.test'}),e=>e.status===409);
});
test('expired and replaced invites fail; concurrent redemption has one winner; reset revokes sessions',async t=>{
 const {accounts,advance}=fixture(t),created=accounts.create({companyName:'Alpha',email:'a@example.test'});
 advance(24*3600000+1);assert.throws(()=>accounts.reviewInvite(created.token),e=>e.status===403);
 const first=accounts.invite(created.company.id),next=accounts.invite(created.company.id);
 assert.throws(()=>accounts.reviewInvite(first.token),e=>e.status===403);
 const results=await Promise.allSettled([accounts.redeem(next.token,password),accounts.redeem(next.token,password)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 const old=results.find(r=>r.status==='fulfilled').value;
 const reset=accounts.invite(created.company.id),fresh=await accounts.redeem(reset.token,password+' new');
 assert.equal(accounts.session(old),null);assert.ok(accounts.session(fresh));
 accounts.logout(fresh);assert.equal(accounts.session(fresh),null);
 const session=await accounts.login('a@example.test',password+' new');advance(12*3600000+1);assert.equal(accounts.session(session),null);
});
test('unknown and wrong-password logins share an error and attempts are bounded',async t=>{
 const {accounts}=fixture(t);await assert.rejects(accounts.login('nobody@example.test','incorrect'),e=>e.status===401 && e.message==='Incorrect email or password.');
 for(let i=1;i<10;i++) await assert.rejects(accounts.login('nobody@example.test','incorrect'),e=>e.status===401);
 await assert.rejects(accounts.login('nobody@example.test','incorrect'),e=>e.status===429);
 const company=accounts.create({companyName:'Alpha',email:'a@example.test'});
 await assert.rejects(accounts.redeem(company.token,'short'),e=>e.status===400);
 assert.ok(accounts.reviewInvite(company.token));
});
test('password reset while login hashes cannot mint a session for the old password',async t=>{
 const {accounts,store}=fixture(t),company=accounts.create({companyName:'Alpha',email:'a@example.test'});
 await accounts.redeem(company.token,password);
 const derive=accounts.passwordHash.bind(accounts);let release,started;
 const waiting=new Promise(resolve=>{started=resolve;});
 accounts.passwordHash=async(...args)=>{const result=await derive(...args);started();await new Promise(resolve=>{release=resolve;});return result;};
 const login=accounts.login('a@example.test',password);await waiting;
 store.db.prepare('UPDATE company_users SET password=?').run(await derive(password+' replacement'));release();
 await assert.rejects(login,e=>e.status===401);
});
