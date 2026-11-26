import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

async function harness() {
  const instances = [];
  class RetellClient {
    constructor(options) { this.options = options; instances.push(this); }
    createWebCall(options) {
      this.callOptions = options;
      this.session = {
        status: 'connecting',
        ready: Promise.resolve(),
        end: async () => { this.session.status = 'ended'; options.hooks.onEnd(); },
      };
      return this.session;
    }
  }
  const source = (await readFile(new URL('../src/browser-call.js', import.meta.url), 'utf8'))
    .replace(/^import .*;\n/, '')
    .replaceAll('export async function', 'async function');
  const context = vm.createContext({ RetellClient, URL, Response });
  vm.runInContext(`${source}\nglobalThis.wrapper = {startVoiceCall, stopVoiceCall};`, context);
  return { ...context.wrapper, instances };
}

test('voice adapter preserves the provider transport URL and never creates a second call', async () => {
  const { startVoiceCall, stopVoiceCall, instances } = await harness();
  let ended = 0;
  await startVoiceCall({ callId: 'call_1', accessToken: 'ephemeral-token', transport: 'livekit', url: 'wss://voice.example.test', iceServers: [], onEnded: () => ended++ });
  const client = instances[0];
  const response = await client.options.fetch('https://api.retellai.com/v3/create-web-call', { method: 'POST' });
  const body = await response.json();
  assert.equal(body.url, 'wss://voice.example.test');
  assert.equal(body.access_token, 'ephemeral-token');
  assert.equal(body.call_id, 'call_1');
  assert.equal(client.callOptions.transcript, false);
  await assert.rejects(client.options.fetch('https://api.retellai.com/v3/create-web-call', { method: 'POST' }), /Unexpected voice SDK request/);
  await assert.rejects(startVoiceCall({ callId: 'call_2', accessToken: 'token2' }), /already running/);
  await stopVoiceCall();
  assert.equal(ended, 1);
  await startVoiceCall({ callId: 'call_2', accessToken: 'token2' });
  assert.equal(instances.length, 2);
});

test('voice adapter rejects unusable sessions and blocks unexpected SDK requests', async () => {
  const { startVoiceCall, instances } = await harness();
  await assert.rejects(startVoiceCall({ callId: 'call_1' }), /usable call session/);
  assert.equal(instances.length, 0);
  await startVoiceCall({ callId: 'call_1', accessToken: 'token' });
  await assert.rejects(instances[0].options.fetch('https://api.retellai.com/v2/stop-call/call_1', { method: 'POST' }), /Unexpected voice SDK request/);
  await assert.rejects(instances[0].options.fetch('https://api.retellai.com/v3/create-web-call', { method: 'GET' }), /Unexpected voice SDK request/);
});
