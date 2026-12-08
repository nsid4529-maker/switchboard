import { createHmac, timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildAgentPayload, buildGreeting, buildPrompt, buildTools } from './conversation.mjs';

function failure(message, status = 502) {
  return Object.assign(new Error(message), { status });
}

function inboundAgents(number) {
  if (number.inbound_agents != null && !Array.isArray(number.inbound_agents)) throw failure('Retell returned an invalid phone-line assignment.');
  const agents = number.inbound_agents || [];
  if (agents.some(agent => !agent || typeof agent.agent_id !== 'string')) throw failure('Retell returned an invalid phone-line assignment.');
  return agents;
}

export class RetellProvider {
  constructor({ apiKey = '', baseUrl = 'https://api.retellai.com', fetchImpl = fetch } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
  }

  async request(method, path, body, timeoutMs = 20000) {
    if (!this.apiKey) throw failure('Add RETELL_API_KEY on the server to enable real calls.', 503);
    let response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.apiKey}`, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw failure('Retell could not be reached. Check the connection and retry.');
    }
    if (!response.ok) {
      let help = response.status === 401 ? ' Check the server API key.' : response.status === 402 ? ' Check Retell billing and account limits.' : response.status === 429 ? ' Wait before trying again.' : '';
      if (response.status === 402) {
        const detail = await response.json().catch(() => ({}));
        if (typeof detail.message === 'string' && /requires a card on file/i.test(detail.message)) help = ' Retell requires a payment card on file for this operation.';
      }
      throw failure(`Retell rejected the request (HTTP ${response.status}).${help}`);
    }
    try {
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    } catch {
      throw failure('Retell returned an unreadable response.');
    }
  }

  async listVoices() {
    const voices = await this.request('GET', '/list-voices');
    if (!Array.isArray(voices)) throw failure('Retell returned an invalid voice list.');
    return voices.filter(v => typeof v.voice_id === 'string').map(v => ({
      voiceId: v.voice_id, name: v.voice_name || v.voice_id, accent: v.accent || '', provider: v.provider || '',
    }));
  }

  async matchingKnowledge(id, texts) {
    const knowledge = await this.request('GET', `/get-knowledge-base/${encodeURIComponent(id)}`);
    const sources = knowledge?.knowledge_base_sources;
    if (knowledge?.knowledge_base_id !== id || knowledge.status !== 'complete' || knowledge.enable_auto_refresh ||
        Object.keys(knowledge.error_messages || {}).length || !Array.isArray(sources) || sources.length !== texts.length) return null;
    for (const expected of texts) {
      const matches = sources.filter(source => source.type === 'text' && source.title === expected.title);
      if (matches.length !== 1) return null;
      let url;
      try { url = new URL(matches[0].content_url); } catch { return null; }
      // Fetch only Retell's observed source CDN, without API credentials or redirects.
      if (url.protocol !== 'https:' || url.hostname !== 'dxc03zgurdly9.cloudfront.net' || url.port || url.username || url.password) return null;
      const response = await this.fetch(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!response.ok || await response.text() !== expected.text) return null;
    }
    return id;
  }

  async getRouting(phoneNumber) {
    if (!/^\+[1-9]\d{7,14}$/.test(phoneNumber || '')) throw failure('Choose a valid international phone number.', 400);
    const number = await this.request('GET', `/get-phone-number/${encodeURIComponent(phoneNumber)}`);
    if (number?.phone_number !== phoneNumber) throw failure('Retell did not confirm this phone number.');
    if (number.fallback_number != null && !/^\+[1-9]\d{7,14}$/.test(number.fallback_number)) throw failure('Retell returned an invalid fallback number.');
    return { phoneNumber, fallbackNumber: number.fallback_number || '',
      paused: typeof number.inbound_fallback_enabled === 'boolean' ? number.inbound_fallback_enabled : null,
      agents: inboundAgents(number).map(agent => ({ agentId: agent.agent_id, version: agent.agent_version })),
      hasWebhook: Boolean(number.inbound_webhook_url), type: number.phone_number_type || 'unknown' };
  }

  async setRouting(phoneNumber, { fallbackNumber, paused }) {
    if (!/^\+[1-9]\d{7,14}$/.test(phoneNumber || '') || !/^\+[1-9]\d{7,14}$/.test(fallbackNumber || '') || fallbackNumber === phoneNumber || typeof paused !== 'boolean')
      throw failure('Choose a different valid fallback number and explicit pause state.', 400);
    // Readback is performed by RoutingService even when this request times out.
    await this.request('PATCH', `/update-phone-number/${encodeURIComponent(phoneNumber)}`, {
      fallback_number: fallbackNumber, inbound_fallback_enabled: paused,
    });
  }

  async listNumbers() {
    const numbers = [], cursors = new Set();
    let cursor;
    for (let page = 0; page < 10; page++) {
      const query = new URLSearchParams({ limit: '100' });
      if (cursor) query.set('pagination_key', cursor);
      const data = await this.request('POST', `/v2/list-phone-numbers?${query}`, {});
      if (!Array.isArray(data?.items) || typeof data.has_more !== 'boolean') throw failure('Retell returned an invalid phone-number list.');
      for (const number of data.items) {
        if (!number || typeof number.phone_number !== 'string' || !/^\+[1-9]\d{7,14}$/.test(number.phone_number)) throw failure('Retell returned an invalid phone number.');
        numbers.push({ phoneNumber: number.phone_number, inboundAgentId: inboundAgents(number)[0]?.agent_id || null });
      }
      if (!data.has_more) return numbers;
      if (typeof data.pagination_key !== 'string' || !data.pagination_key || cursors.has(data.pagination_key)) throw failure('Retell returned invalid phone-number pagination.');
      cursor = data.pagination_key;
      cursors.add(cursor);
    }
    throw failure('Too many phone numbers to list in this prototype.');
  }

  async prepare(profile, { webhookUrl, automaticTestNumber = '', handoffNotes = false } = {}) {
    if (profile.demoDataset && (!webhookUrl || new URL(webhookUrl).protocol !== 'https:')) throw failure('Public HTTPS is required for the fictional customer tools.', 400);
    if ((profile.bookingEnabled || profile.approvedBookingEnabled) && (!webhookUrl || new URL(webhookUrl).protocol !== 'https:')) throw failure('Public HTTPS is required for calendar booking tools.', 400);
    if (profile.escalationPhone && (!/^\+[1-9]\d{6,14}$/.test(profile.escalationPhone) || profile.escalationPhone === profile.phoneNumber)) {
      throw failure('The handoff number must be a different valid international phone number.', 400);
    }
    let voiceId = profile.voiceId;
    if (!voiceId) {
      const voices = await this.listVoices();
      const accent = profile.language === 'en-GB' ? /british|english[- ]?uk|united kingdom/i : /american|united states/i;
      voiceId = (voices.find(v => accent.test(v.accent)) || voices[0])?.voiceId;
      if (!voiceId) throw failure('No voices are available in this Retell account.');
    }
    let agentId, llmId, knowledgeBaseId, createdKnowledge = false;
    try {
      const knowledgeText = profile.knowledgeText?.trim() || '';
      const knowledgeUrls = (profile.knowledgeUrls || '').split(/\r?\n/).map(url => url.trim()).filter(Boolean);
      const brainEntries = profile.brain?.entries || [];
      const knowledgeTexts = [
        ...(knowledgeText ? [{ title: 'Business FAQs', text: knowledgeText }] : []),
        // One source avoids Retell's per-knowledge-base text-source quota; retrieval still chunks each note's text.
        ...(brainEntries.length ? [{ title: `Client brain v${profile.brain.revision || 0}`, text: brainEntries.map(entry => `[brain:${entry.id}:r${entry.revision}] ${entry.title}\n${entry.content}`).join('\n\n') }] : []),
      ];
      if (knowledgeTexts.length && !knowledgeUrls.length && profile.prepared?.knowledgeBaseId)
        knowledgeBaseId = await this.matchingKnowledge(profile.prepared.knowledgeBaseId, knowledgeTexts);
      if (!knowledgeBaseId && (knowledgeTexts.length || knowledgeUrls.length)) {
        const form = new FormData();
        form.set('knowledge_base_name', `Switchboard ${profile.id.slice(0, 8)} r${profile.revision}`.slice(0, 39));
        form.set('enable_auto_refresh', 'false');
        if (knowledgeTexts.length) form.set('knowledge_base_texts', JSON.stringify(knowledgeTexts));
        if (knowledgeUrls.length) form.set('knowledge_base_urls', JSON.stringify(knowledgeUrls));
        let knowledge = await this.request('POST', '/create-knowledge-base', form);
        if (typeof knowledge?.knowledge_base_id !== 'string') throw failure('Retell did not return a knowledge-base identifier.');
        knowledgeBaseId = knowledge.knowledge_base_id;
        createdKnowledge = true;
        // shortcut: long indexing jobs need a background queue; this prototype bounds indexing checks to eight polls.
        for (let attempt = 0; ['in_progress', 'refreshing_in_progress'].includes(knowledge.status) && attempt < 8; attempt++) {
          await sleep(1000);
          knowledge = await this.request('GET', `/get-knowledge-base/${encodeURIComponent(knowledgeBaseId)}`, undefined, 5000);
        }
        if (['in_progress', 'refreshing_in_progress'].includes(knowledge.status))
          throw failure('Knowledge indexing took too long. Use a smaller FAQ or fewer URLs, then try again.', 503);
        if (knowledge.status !== 'complete' || !Array.isArray(knowledge.knowledge_base_sources) || !knowledge.knowledge_base_sources.length ||
          (knowledge.error_messages && Object.keys(knowledge.error_messages).length))
          throw failure('Retell could not index all the business knowledge. Check the sources and try again.');
      }
      const llm = await this.request('POST', '/create-retell-llm', {
        model_config: { type: 'cascading', primary: { model: 'gpt-4.1' }, temperature: 0.2 },
        begin_message: buildGreeting(profile), general_prompt: buildPrompt(profile, { automaticTestNumber, handoffNotes }), general_tools: buildTools(profile, webhookUrl, { handoffNotes }),
        default_dynamic_variables: { browser_test: 'false' },
        ...(knowledgeBaseId ? { knowledge_base_ids: [knowledgeBaseId] } : {}),
      });
      if (typeof llm?.llm_id !== 'string') throw failure('Retell did not return an engine identifier.');
      llmId = llm.llm_id;
      const agent = await this.request('POST', '/create-agent', buildAgentPayload(profile, llmId, webhookUrl, voiceId));
      agentId = typeof agent?.agent_id === 'string' ? agent.agent_id : undefined;
      if (typeof agent?.agent_id !== 'string' || !Number.isInteger(agent.version) || agent.version < 0) {
        throw failure('Retell did not return a valid agent revision.');
      }
      return { agentId: agent.agent_id, llmId, revision: profile.revision, version: agent.version,
        knowledgeBaseId: knowledgeBaseId || null, webhookUrl: webhookUrl || null, handoffNotes: Boolean(handoffNotes && webhookUrl),
        brainRevision: profile.brain?.revision || 0, brainEntryCount: brainEntries.length };
    } catch (error) {
      if (agentId) await this.request('DELETE', `/delete-agent/${encodeURIComponent(agentId)}`).catch(() => {});
      if (llmId) await this.request('DELETE', `/delete-retell-llm/${encodeURIComponent(llmId)}`).catch(() => {});
      if (createdKnowledge) await this.request('DELETE', `/delete-knowledge-base/${encodeURIComponent(knowledgeBaseId)}`).catch(() => {});
      throw error;
    }
  }

  async createWebCall(prepared, { lineId } = {}) {
    const call = await this.request('POST', '/v3/create-web-call', {
      agent_id: prepared.agentId, agent_version: prepared.version,
      metadata: { line_id: lineId, revision: prepared.revision, source: 'switchboard-browser-test' },
      retell_llm_dynamic_variables: { browser_test: 'true' },
    });
    if (typeof call?.access_token !== 'string' || typeof call.call_id !== 'string' || call.transport !== 'gateway' || !Array.isArray(call.ice_servers)) {
      throw failure('Retell returned incomplete browser-call connection details.');
    }
    return { accessToken: call.access_token, callId: call.call_id, transport: call.transport, iceServers: call.ice_servers, expiresAt: call.expires_at,
      ...(typeof call.url === 'string' ? { url: call.url } : {}) };
  }

  async activate(prepared, { phoneNumber, previousAgentId, restorePublished = false } = {}) {
    if (!/^\+[1-9]\d{6,14}$/.test(phoneNumber || '')) throw failure('Choose a valid international phone number.', 400);
    if (!Number.isInteger(prepared.version) || prepared.version < 0) throw failure('Prepare a valid saved revision before activation.', 400);
    const path = `/get-phone-number/${encodeURIComponent(phoneNumber)}`;
    const assertAvailable = number => {
      if (number?.phone_number !== phoneNumber) throw failure('Retell did not confirm this phone number belongs to your account.');
      if (number.inbound_webhook_url || inboundAgents(number).some(a => a.agent_id !== prepared.agentId && a.agent_id !== previousAgentId)) {
        throw failure('This number already has another inbound agent or routing webhook. Choose an unassigned number.', 409);
      }
    };
    assertAvailable(await this.request('GET', path));
    if (restorePublished) {
      const agent = await this.request('GET', `/get-agent/${encodeURIComponent(prepared.agentId)}?version=${prepared.version}`);
      if (agent?.agent_id !== prepared.agentId || agent.version !== prepared.version || agent.is_published !== true || (prepared.webhookUrl && agent.webhook_url !== prepared.webhookUrl))
        throw failure('The previous published agent version could not be verified.', 409);
    } else await this.request('POST', `/publish-agent-version/${encodeURIComponent(prepared.agentId)}`, { version: prepared.version });
    // shortcut: Retell has no conditional number update; avoid concurrent dashboard routing changes during activation.
    assertAvailable(await this.request('GET', path));
    const number = await this.request('PATCH', `/update-phone-number/${encodeURIComponent(phoneNumber)}`, {
      inbound_agents: [{ agent_id: prepared.agentId, agent_version: prepared.version, weight: 1 }],
    });
    if (number?.phone_number !== phoneNumber || number.inbound_webhook_url || inboundAgents(number).length !== 1 || number.inbound_agents[0].agent_id !== prepared.agentId || number.inbound_agents[0].agent_version !== prepared.version) {
      throw failure('The phone-line change could not be confirmed. Check routing in Retell before retrying.');
    }
  }

  verifyWebhook(rawBody, signature) {
    if (!this.apiKey || typeof signature !== 'string' || (typeof rawBody !== 'string' && !Buffer.isBuffer(rawBody))) return false;
    const match = /^v=(\d+),d=([0-9a-f]{64})$/i.exec(signature);
    if (!match) return false;
    const timestamp = Number(match[1]);
    if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > 300000) return false;
    // Retell's official SDK signs the exact raw body followed by the millisecond timestamp.
    const digest = createHmac('sha256', this.apiKey).update(rawBody).update(String(timestamp)).digest();
    return timingSafeEqual(digest, Buffer.from(match[2], 'hex'));
  }
}
