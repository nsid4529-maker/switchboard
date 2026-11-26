import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { GoogleConnection, googleScopes } from '../src/google-auth.mjs';

function fixture(t, response = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const requests = [];
  const options = { db, clientId: 'oauth-client', clientSecret: 'server-client-secret', redirectUri: 'https://switchboard.example/api/calendar/oauth', fetchImpl: async (url, init) => {
    requests.push({ url, ...init });
    if (response.error) throw response.error;
    return new Response(response.raw ?? JSON.stringify(response.body ?? { scope: googleScopes.join(' '), refresh_token: 'very-private-refresh-token' }), { status: response.status ?? 200 });
  } };
  const connection = new GoogleConnection(options);
  const complete = (state, changes = {}) => connection.finish({ state, cookie: state, code: 'authorization-code', sessionValid: session => session === 'admin-session', ...changes });
  return { db, requests, options, connection, complete };
}

test('Google authorization requests use exact scopes, offline consent, random state and PKCE', t => {
  const { connection } = fixture(t);
  const first = connection.begin('admin-session');
  const second = connection.begin('admin-session');
  assert.notEqual(first.state, second.state);
  assert.match(first.state, /^[a-f0-9]{64}$/);
  const url = new URL(first.url);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://switchboard.example/api/calendar/oauth');
  assert.equal(url.searchParams.get('scope'), googleScopes.join(' '));
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(connection.pending.get(first.state).verifier).digest('base64url'));
  assert.ok(!first.url.includes('server-client-secret'));
});

test('OAuth callback binds state to browser cookie and active initiating session, and rejects expiry', async t => {
  const { connection, complete, requests } = fixture(t);
  const { state } = connection.begin('admin-session');
  for (const changes of [{ cookie: '' }, { cookie: 'a'.repeat(64) === state ? 'b'.repeat(64) : 'a'.repeat(64) }, { cookie: 'é'.repeat(64) }, { state: 'unknown' }, { sessionValid: () => false }]) {
    await assert.rejects(complete(state, changes), error => error.status === 403);
  }
  connection.pending.get(state).expires = Date.now() - 1;
  await assert.rejects(complete(state), error => error.status === 403);
  assert.equal(requests.length, 0);
  assert.equal(connection.connected, false);
});

test('OAuth success stores only authenticated ciphertext and survives a new connection instance', async t => {
  const { connection, complete, requests, db, options } = fixture(t);
  const { state } = connection.begin('admin-session');
  const verifier = connection.pending.get(state).verifier;
  await complete(state);
  assert.equal(connection.connected, true);
  assert.equal(connection.refreshToken(), 'very-private-refresh-token');
  const stored = db.prepare('SELECT value FROM google_connection WHERE id=1').get().value;
  assert.ok(!stored.includes('very-private-refresh-token'));
  assert.ok(!stored.includes('server-client-secret'));
  assert.equal(new GoogleConnection(options).refreshToken(), 'very-private-refresh-token');
  assert.equal(requests[0].body.get('code_verifier'), verifier);
  assert.equal(requests[0].body.get('client_secret'), 'server-client-secret');
  assert.equal(requests[0].redirect, 'error');
  assert.ok(requests[0].signal instanceof AbortSignal);
  await assert.rejects(complete(state), error => error.status === 403);
  assert.throws(() => connection.begin('admin-session'), error => error.status === 409);
  assert.equal(requests.length, 1);
});

test('partial Google consent, missing refresh credentials and denied approval never create a connection', async t => {
  for (const body of [{ scope: googleScopes[0], refresh_token: 'secret' }, { scope: googleScopes.join(' ') }, { scope: googleScopes.join(' '), refresh_token: '' }, null]) {
    const { connection, complete, db } = fixture(t, { raw: JSON.stringify(body) });
    const { state } = connection.begin('admin-session');
    await assert.rejects(complete(state), error => error.status === 400);
    assert.equal(connection.connected, false);
    assert.equal(db.prepare('SELECT count(*) AS count FROM google_connection').get().count, 0);
  }
  const { connection, complete, requests } = fixture(t);
  const { state } = connection.begin('admin-session');
  await assert.rejects(complete(state, { code: '' }), error => error.status === 400);
  await assert.rejects(complete(state), error => error.status === 403);
  assert.equal(requests.length, 0);
});

test('Google connection errors are sanitized and cannot replay a consumed authorization state', async t => {
  for (const response of [{ error: new Error('secret-token-from-network') }, { status: 400, body: { error_description: 'secret-token-from-provider' } }, { raw: 'not json secret-token' }]) {
    const { connection, complete, requests } = fixture(t, response);
    const { state } = connection.begin('admin-session');
    await assert.rejects(complete(state), error => error.status === 502 && !error.message.includes('secret-token'));
    await assert.rejects(complete(state), error => error.status === 403);
    assert.equal(connection.connected, false);
    assert.equal(requests.length, 1);
  }
});

test('unconfigured OAuth and tampered ciphertext fail closed without exposing a token', async t => {
  const { connection, complete, db, options } = fixture(t);
  assert.throws(() => new GoogleConnection({ db }).begin('session'), error => error.status === 503);
  assert.throws(() => connection.refreshToken(), error => error.status === 503);
  await complete(connection.begin('admin-session').state);
  assert.throws(() => new GoogleConnection({ ...options, clientSecret: 'different-server-secret' }).refreshToken(), error => error.status === 503 && !error.message.includes('very-private'));
  const sealed = JSON.parse(db.prepare('SELECT value FROM google_connection WHERE id=1').get().value);
  const bytes = Buffer.from(sealed.data, 'base64'); bytes[0] ^= 1; sealed.data = bytes.toString('base64');
  db.prepare('UPDATE google_connection SET value=? WHERE id=1').run(JSON.stringify(sealed));
  assert.throws(() => connection.refreshToken(), error => error.status === 503);
});

test('disconnect removes stored access and permits a new authorization attempt', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const connection = new GoogleConnection({db,clientId:'test-client',clientSecret:'test-secret',redirectUri:'https://example.com/callback'});
    db.prepare('INSERT INTO google_connection(id,value) VALUES(1,?)').run('not-a-real-token');
    assert.equal(connection.connected,true);
    connection.disconnect();
    assert.equal(connection.connected,false);
    assert.throws(()=>connection.refreshToken(),/Connect Google/);
    assert.ok(connection.begin('session').url.startsWith('https://accounts.google.com/'));
  } finally {db.close();}
});

test('company refresh tokens are isolated and cannot be copied between scopes; legacy stays readable',async t=>{
 const {db,options,connection,complete}=fixture(t);
 await complete(connection.begin('admin-session').state);
 const a=new GoogleConnection({...options,scope:'company-a'}),b=new GoogleConnection({...options,scope:'company-b'});
 const state=a.begin('owner-a').state;await a.finish({state,cookie:state,code:'code',sessionValid:()=>true});
 assert.equal(b.connected,false);assert.equal(a.refreshToken(),'very-private-refresh-token');
 const saved=db.prepare('SELECT value FROM google_company_connections WHERE company_id=?').get('company-a').value;
 db.prepare('INSERT INTO google_company_connections VALUES(?,?)').run('company-b',saved);
 assert.throws(()=>b.refreshToken(),e=>e.status===503);
 a.disconnect();assert.equal(a.connected,false);assert.equal(connection.refreshToken(),'very-private-refresh-token');
});
test('disconnect or session revocation during OAuth token exchange cannot reconnect the account',async t=>{
 for(const revokeSession of [true,false]) {
  let release,valid=true;const {options}=fixture(t);
  const connection=new GoogleConnection({...options,fetchImpl:()=>new Promise(resolve=>{release=()=>resolve(new Response(JSON.stringify({scope:googleScopes.join(' '),refresh_token:'secret'})));})});
  const state=connection.begin('session').state,pending=connection.finish({state,cookie:state,code:'code',sessionValid:()=>valid});
  if(revokeSession)valid=false;else connection.disconnect();release();
  await assert.rejects(pending,e=>e.status===403);assert.equal(connection.connected,false);
 }
});
