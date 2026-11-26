import { RetellClient } from 'retell-client-js-sdk';

let call;

export async function startVoiceCall({ accessToken, callId, transport, url, iceServers, expiresAt, onUpdate, onEnded, onError }) {
  if (call && call.status !== 'ended') throw new Error('A voice test is already running.');
  if (!accessToken || !callId) throw new Error('The voice provider did not return a usable call session.');
  let consumed = false;
  const client = new RetellClient({
    key: 'server-created-session',
    // Keep the private API key server-side and connect only the session the server authorised.
    fetch: async (requestUrl, init) => {
      if (consumed || new URL(String(requestUrl)).pathname !== '/v3/create-web-call' || init?.method !== 'POST') throw new Error('Unexpected voice SDK request.');
      consumed = true;
      return new Response(JSON.stringify({ call_id: callId, access_token: accessToken, transport, url, ice_servers: iceServers, expires_at: expiresAt }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  call = client.createWebCall({
    agent_id: 'server-controlled',
    transcript: false,
    hooks: {
      onStatus: (value) => { if (value !== 'ended') onUpdate?.(value); },
      onEnd: () => { onEnded?.(); },
      onError: (error) => { onError?.(error); },
    },
  });
  await call.ready;
}

export async function stopVoiceCall() {
  const active = call;
  if (active && active.status !== 'ended') await active.end();
}
