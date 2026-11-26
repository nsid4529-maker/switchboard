import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Exercise the shipped handlers with a minimal DOM; the integrated browser check covers native dialog behaviour.
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const helpers = source.slice(source.indexOf('let loginDismissed ='), source.indexOf('function setBusy('));
const handlers = source.slice(source.indexOf("$('#close-login').addEventListener"), source.indexOf("window.addEventListener('beforeunload'"));
const mfaHandlers = source.slice(source.indexOf('function loginMfa('),source.indexOf('async function loadSecurity('));
function fixture(api = async () => ({})) {
  const nodes = new Map(), navigations = [];
  function node(selector) {
    if (!nodes.has(selector)) nodes.set(selector, {
      id: selector.slice(1), hidden: false, open: false, value: '', checked: false, required: false, disabled: false,
      textContent: '', listeners: {},
      addEventListener(type, handler) { this.listeners[type] = handler; },
      async emit(type, props = {}) { return this.listeners[type]?.({ target: this, currentTarget: this, preventDefault() {}, ...props }); },
      showModal() { this.open = true; },
      close() { this.open = false; this.emit('close'); },
      focus() { this.focused = true; },
      getBoundingClientRect() { return { left: 100, right: 400, top: 100, bottom: 500 }; },
    });
    return nodes.get(selector);
  }
  const form = node('#login-form');
  form.elements = { password: node('#password'), email: node('#email'), code:node('#code') };
  node('#login-mfa').hidden=true;
  form.querySelector = () => node('#submit');
  const context = vm.createContext({
    $: node, api, status: { authenticated: true },
    document: { querySelectorAll: () => [...nodes.values()].filter(n => n.open) },
    window: { location: { replace: url => navigations.push(url) } },
    busy: false, callActive: false, dirty: true, jobDirty: true, approvalDirty: true, brainDirty: true,
    confirmDiscard: () => true, notify: () => {}, resetDataConnection: () => {},
  });
  vm.runInContext(helpers + handlers + mfaHandlers, context);
  return { node, context, navigations };
}

test('a wrong password can be dismissed and retried without revealing workspace data', async () => {
  let attempts = 0;
  const f = fixture(async () => { attempts++; if (attempts === 1) throw new Error('Incorrect email or password.'); return {}; });
  const dialog = f.node('#login-dialog'), form = f.node('#login-form');
  f.context.showLogin();
  form.elements.email.value = 'owner@example.test'; form.elements.password.value = 'incorrect password';
  await form.emit('submit');
  assert.equal(f.node('#login-error').textContent, 'Incorrect email or password.');
  assert.equal(f.node('#submit').disabled, false);
  await f.node('#close-login').emit('click');
  assert.equal(dialog.open, false);
  assert.equal(f.node('.shell').hidden, true);
  assert.equal(f.node('#signed-out').hidden, false);
  assert.equal(form.elements.password.value, '');
  assert.equal(f.node('#reopen-login').focused, true);
  f.context.showLogin();
  assert.equal(dialog.open, false, 'late unauthorised responses must not trap the user again');
  await f.node('#reopen-login').emit('click');
  assert.equal(dialog.open, true);
  form.elements.password.value = 'correct password';
  await form.emit('submit');
  assert.deepEqual(f.navigations, ['/']);
});

test('authenticator challenge keeps the workspace hidden and can be retried or cancelled',async()=>{
  const sent=[],f=fixture(async(path,method,body)=>{
    sent.push({path,body});
    if(path==='/api/login')return {mfaRequired:true};
    if(body.code==='000000')throw new Error('Incorrect code.');
    return {authenticated:true};
  }),form=f.node('#login-form');
  f.context.showLogin();form.elements.email.value='owner@example.test';form.elements.password.value='secret';
  await form.emit('submit');assert.equal(f.node('#login-mfa').hidden,false);assert.deepEqual(f.navigations,[]);
  assert.equal(f.node('.shell').hidden,true);assert.equal(form.elements.password.value,'');assert.equal(form.elements.password.disabled,true);
  form.elements.code.value='000000';await form.emit('submit');assert.equal(f.node('#login-error').textContent,'Incorrect code.');assert.deepEqual(f.navigations,[]);
  await f.node('#login-restart').emit('click');assert.equal(form.elements.password.disabled,false);assert.equal(form.elements.code.value,'');
  form.elements.password.value='secret';await form.emit('submit');form.elements.code.value='123456';await form.emit('submit');
  assert.equal(sent.at(-1).path,'/api/login/mfa');assert.equal(sent.at(-1).body.password,undefined);assert.deepEqual(f.navigations,['/']);
});

test('backdrop click dismisses, content click does not, and Escape is not cancelled', async () => {
  const f = fixture(), dialog = f.node('#login-dialog');
  f.context.showLogin();
  await dialog.emit('click', { clientX: 200, clientY: 200 });
  assert.equal(dialog.open, true);
  await dialog.emit('click', { target: f.node('#password'), clientX: 0, clientY: 0 });
  assert.equal(dialog.open, true);
  await dialog.emit('click', { clientX: 20, clientY: 20 });
  assert.equal(dialog.open, false);
  assert.equal(dialog.listeners.cancel, undefined, 'native Escape must be allowed to close the dialog');
});

test('company credentials and explicit operator mode submit different payloads', async () => {
  const submitted = [], f = fixture(async (path, method, body) => submitted.push({path,method,body}));
  const form = f.node('#login-form'), toggle = f.node('#operator-login');
  form.elements.email.value = 'owner@example.test'; form.elements.password.value = 'company password';
  await form.emit('submit');
  assert.equal(submitted[0].body.email, 'owner@example.test');
  toggle.checked = true; await toggle.emit('change');
  assert.equal(form.elements.email.required, false);
  assert.equal(form.elements.email.disabled, true);
  assert.equal(f.node('#login-email-label').hidden, true);
  form.elements.password.value = 'operator password';
  await form.emit('submit');
  assert.equal(Object.hasOwn(submitted[1].body, 'email'), false);
  assert.equal(submitted[1].body.password, 'operator password');
  toggle.checked = false; await toggle.emit('change');
  assert.equal(form.elements.email.required, true);
  assert.equal(form.elements.email.disabled, false);
});

test('session loss closes private dialogs and logout reloads instead of retaining another account’s data', async () => {
  const f = fixture();
  f.node('#call-dialog').open = true;
  f.context.showLogin();
  assert.equal(f.node('#call-dialog').open, false);
  f.context.showWorkspace();
  assert.equal(f.node('.shell').hidden, true, 'an unauthenticated session cannot reveal the workspace');
  f.context.status.authenticated = true;
  f.context.showWorkspace();
  assert.equal(f.node('.shell').hidden, false);
  assert.equal(f.node('#signed-out').hidden, true);
  await f.node('#logout').emit('click');
  assert.equal(f.node('.shell').hidden, true);
  assert.deepEqual(f.navigations, ['/']);
  assert.equal(f.context.dirty, false);
});
