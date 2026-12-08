import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccessPolicy } from '../src/access-policy.mjs';
import { Store } from '../src/store.mjs';
import { Accounts } from '../src/accounts.mjs';
import { Mfa, totp } from '../src/mfa.mjs';

const env = {REQUIRE_MFA:'true', ADMIN_PASSWORD:'fictional operator passphrase', ACCOUNT_ENCRYPTION_KEY:'ab'.repeat(32)};
const subjectFor = principal => principal.role === 'company' ? principal.userId : 'operator';
const setup = (settings = env, enabled = new Set()) => createAccessPolicy({env:settings, mfa:{status:subject => ({enabled:enabled.has(subject)})}, subjectFor});
const owner = {role:'company',userId:'owner-a',companyId:'company-a'}, operator = {role:'admin'};

test('MFA policy is opt-in and invalid deployment flags or missing prerequisites fail closed', () => {
  for (const flag of [undefined, '', 'false']) {
    const policy = setup({REQUIRE_MFA:flag});
    assert.equal(policy.required, false);
    assert.deepEqual(policy.status(owner), {mfaEnforced:false,enrollmentRequired:false});
    assert.doesNotThrow(() => policy.assertRequest(owner, 'GET', '/api/lines'));
  }
  for (const flag of [true, false, 'TRUE', 'False', '1', ' true ', 1])
    assert.throws(() => setup({...env,REQUIRE_MFA:flag}), /REQUIRE_MFA must/);
  for (const key of [undefined, '', 'short', 'z'.repeat(64), 'ab'.repeat(31)])
    assert.throws(() => setup({...env,ACCOUNT_ENCRYPTION_KEY:key}), /ACCOUNT_ENCRYPTION_KEY/);
  for (const password of [undefined, '', 'short', 'a'.repeat(257)])
    assert.throws(() => setup({...env,ADMIN_PASSWORD:password}), /ADMIN_PASSWORD/);
  assert.equal(setup().required, true);
});

test('both owner and operator must enroll before reading or changing any private route', () => {
  const policy = setup();
  for (const principal of [owner, operator]) {
    assert.deepEqual(policy.status(principal), {mfaEnforced:true,enrollmentRequired:true});
    for (const [method, path] of [['GET','/api/lines'],['GET','/api/calls'],['GET','/api/companies'],
      ['POST','/api/calendar/connect'],['PUT','/api/lines/line-id/operations/alert-id'],
      ['GET','/api/lines/line-id/privacy/export'],['GET','/api/account/security/extra'],
      ['GET','/api/account/security/setup'],['POST','/api/account/security'],['POST','/api/account/security/confirm/']])
      assert.throws(() => policy.assertRequest(principal,method,path), {status:403});
  }
  assert.deepEqual(policy.status(null), {mfaEnforced:true,enrollmentRequired:false});
  assert.throws(() => policy.assertRequest(null,'GET','/api/lines'), {status:401});
  assert.throws(() => policy.assertRequest({role:'staff'},'GET','/api/lines'), {status:401});
  assert.throws(() => policy.assertRequest({role:'company'},'GET','/api/lines'), {status:401});
});

test('enrollment allowlist permits exact security methods and logout without opening data access', () => {
  const policy = setup();
  for (const [method,path] of [['GET','/api/status'],['POST','/api/logout'],['GET','/api/account/security'],
    ['POST','/api/account/security/setup'],['POST','/api/account/security/confirm']])
    assert.doesNotThrow(() => policy.assertRequest(owner,method,path));
  assert.throws(() => policy.assertRequest(owner,'GET','/api/account/security?next=/api/lines'), {status:403});
  const enrolled = setup(env,new Set(['owner-a']));
  assert.equal(enrolled.status(owner).enrollmentRequired,false);
  assert.doesNotThrow(() => enrolled.assertRequest(owner,'GET','/api/lines'));
  assert.equal(enrolled.status(operator).enrollmentRequired,true);
});

test('real authenticator enrollment unlocks only that subject after a proven code', t => {
  const store = new Store(':memory:',{seed:false}), accounts = new Accounts(store), now = 1800000000000;
  t.after(() => store.close());
  const mfa = new Mfa({db:store.db,encryptionKey:env.ACCOUNT_ENCRYPTION_KEY,now:() => now,throttle:(...args) => accounts.throttle(...args)});
  const policy = createAccessPolicy({env,mfa,subjectFor});
  mfa.begin(owner.userId,'authenticated-session');
  assert.equal(policy.status(owner).enrollmentRequired,true);
  const pending = store.db.prepare('SELECT secret FROM mfa_pending WHERE subject=?').get(owner.userId);
  const code = totp(mfa.decrypt(owner.userId,pending.secret),Math.floor(now/30000));
  assert.throws(() => mfa.confirm(owner.userId,'other-session',code), {status:403});
  assert.equal(policy.status(owner).enrollmentRequired,true);
  mfa.confirm(owner.userId,'authenticated-session',code);
  assert.doesNotThrow(() => policy.assertRequest(owner,'GET','/api/lines'));
  assert.throws(() => policy.assertRequest(operator,'GET','/api/lines'), {status:403});
});

test('tenant ownership stays separate from MFA and operators retain explicitly broad access', t => {
  const store = new Store(':memory:',{seed:false}), accounts = new Accounts(store);
  t.after(() => store.close());
  const a = accounts.create({companyName:'Fictional A',email:'a@example.test'}), b = accounts.create({companyName:'Fictional B',email:'b@example.test'});
  const legacy = store.create({});
  const principal = {...owner,companyId:a.company.id};
  const policy = setup(env,new Set([owner.userId,'operator']));
  policy.assertRequest(principal,'GET','/api/lines');
  assert.equal(accounts.requireLine(principal,a.line.id).id,a.line.id);
  for (const line of [b.line,legacy]) assert.throws(() => accounts.requireLine(principal,line.id),{status:404});
  assert.deepEqual(accounts.visibleLines(principal).map(line => line.id),[a.line.id]);
  assert.equal(accounts.visibleLines(operator).length,3);
  assert.equal(accounts.requireLine(operator,b.line.id).id,b.line.id);
});
