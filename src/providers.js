import { requestUrl } from 'obsidian';

/* ------------------------------ providers ------------------------------ */
/*
 * Every provider has the same interface:
 *   id, name, usable (configured enough to use), cloud (server is not on this computer/network)
 *   listModels() -> [{ name, label?, caps: ['completion'|'tools'|'vision'|'embedding'], size? }]
 *   chat(model, messages, { onToken, signal, tools, temperature, stream }) -> { content, toolCalls }
 *   embed(model, texts) -> [vector]
 * Messages use one internal format (Ollama-like):
 *   { role: 'system'|'user'|'assistant'|'tool', content, images?: [base64],
 *     tool_calls?: [{ id, function: { name, arguments } }], tool_call_id?, tool_name? }
 */

export const OPENAI_PRESETS = [
  { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1' },
  { name: 'llama.cpp server', baseUrl: 'http://localhost:8080/v1' },
  { name: 'OpenVINO Model Server', baseUrl: 'http://localhost:8000/v3' },
  { name: 'vLLM', baseUrl: 'http://localhost:8000/v1' },
  { name: 'Jan', baseUrl: 'http://localhost:1337/v1' },
  { name: 'Other OpenAI-compatible server', baseUrl: '' },
];

export function normalizeUrl(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  return u;
}

/**
 * An Ollama cloud model (e.g. gpt-oss:120b-cloud, glm-4.6:cloud): listed by the local Ollama but
 * run on ollama.com, so prompts leave this computer. Newer Ollama marks them with remote_host /
 * remote_model in /api/tags; the name ending is the fallback.
 * @param {string} name
 * @param {any} [tag] the model's /api/tags entry, when known
 */
export function isOllamaCloudModel(name, tag) {
  if (tag && (tag.remote_host || tag.remote_model)) return true;
  return /(^|[-:])cloud$/i.test(String(name || '').trim());
}

/** True for this computer, the local network, Tailscale-style ranges and bare host names. */
export function isLocalUrl(url) {
  let host;
  try { host = new URL(normalizeUrl(url)).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, ''); } catch (_) { return false; }
  if (!host) return false;
  // An IPv4 address written as IPv6 (::ffff:127.0.0.1, which URL turns into ::ffff:7f00:1).
  const v4 = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (v4) { const a = parseInt(v4[1], 16); const b = parseInt(v4[2], 16); host = [a >> 8, a & 255, b >> 8, b & 255].join('.'); }
  if (host === 'localhost' || host === '::' || host === '::1' || /\.(local|lan|home|internal|localdomain|home\.arpa)$/.test(host)) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (m) {
    const a = Number(m[1]); const b = Number(m[2]);
    return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)) return true;
  return !host.includes('.') && !host.includes(':'); // e.g. "homeserver"
}

/** Model refs: "model" (Ollama, kept bare for older settings) or "providerId::model". */
export function parseRef(ref) {
  const s = String(ref || '');
  const i = s.indexOf('::');
  return i < 0 ? { pid: 'ollama', model: s } : { pid: s.slice(0, i), model: s.slice(i + 2) };
}

export function makeRef(pid, model) { return pid === 'ollama' ? model : `${pid}::${model}`; }

export function mimeFromB64(b64) {
  const s = String(b64 || '').slice(0, 16);
  if (s.startsWith('iVBOR')) return 'image/png';
  if (s.startsWith('/9j/')) return 'image/jpeg';
  if (s.startsWith('UklGR')) return 'image/webp';
  if (s.startsWith('R0lGOD')) return 'image/gif';
  return 'image/png';
}

export function parseToolArgs(a) {
  if (a && typeof a === 'object') return a;
  try { return JSON.parse(a || '{}'); } catch (_) { return {}; }
}

/** Name-based guess of what a model can do, for servers that don't say. */
export function guessCaps(id) {
  const n = String(id).toLowerCase();
  if (/embed|bge-|minilm|\be5-|gte-|arctic-embed/.test(n)) return ['embedding'];
  if (/whisper|tts|dall-e|gpt-image|imagen|moderation|davinci|babbage|realtime|transcribe|audio|rerank|veo|aqa|sora|lyria|guard/.test(n)) return [];
  const caps = ['completion', 'tools'];
  if (/qwen3|qwq|deepseek-r1|r1-distill|gpt-oss|magistral|reason|think|smollm3|exaone-deep|nemotron.*nano|granite-?4.*(think|reason)/.test(n)) caps.push('thinking');
  if (/gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|\bo[34]\b|o[34]-|gemini|claude|pixtral|mistral-(small|medium)|magistral|llava|vision|[-_.]vl\b|-vl-|vl:|gemma-?3|llama-4|qwen2\.5-?vl|qwen3-?vl|minicpm-v|moondream|grok-4|phi-4-multimodal|internvl/.test(n)) caps.push('vision');
  return caps;
}

export function apiErrorMessage(provider, status, msg) {
  const m = String(msg || '').trim() || `HTTP ${status}`;
  if (status === 401 || status === 403) return `${provider} rejected the request (HTTP ${status}): ${m}\nCheck the API key in settings.`;
  if (status === 429) return `${provider} is rate-limiting or out of credit (HTTP 429): ${m}`;
  return `${provider} error (HTTP ${status}): ${m}`;
}

export function errorText(json, text) {
  try {
    const e = json && json.error;
    if (typeof e === 'string') return e;
    if (e && e.message) return e.message;
    if (json && json.message) return json.message;
  } catch (_) { /* ignore */ }
  return text;
}

/** Reads a fetch() body line by line. */
export async function* readLines(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      yield line;
    }
  }
  if (buf) yield buf;
}

/**
 * POST JSON with streaming via fetch(); falls back to requestUrl() without streaming
 * when fetch() is blocked (CORS) or `stream` is false. Retries once without
 * `temperature` when a model refuses it (e.g. some reasoning models).
 * Returns { streamed: true, res } or { streamed: false, json }.
 */
/**
 * @param {string} providerName
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {any} body
 * @param {{ signal?: AbortSignal, stream?: boolean }} [opts]
 */
export async function postJson(providerName, url, headers, body, { signal, stream = true } = {}) {
  const attempt = async (b) => {
    if (stream && b.stream) {
      let res = null;
      try {
        res = await fetch(url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: JSON.stringify(b), signal });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        if (signal && signal.aborted) throw Object.assign(new Error('stopped'), { name: 'AbortError' });
        console.warn(`[vault-chat] ${providerName}: streaming request failed, retrying without streaming`, e);
      }
      if (res) {
        if (res.ok) return { streamed: true, res };
        const t = await res.text();
        let j = null; try { j = JSON.parse(t); } catch (_) { /* ignore */ }
        return { error: { status: res.status, msg: errorText(j, t) } };
      }
    }
    const r = await requestUrl({ url, method: 'POST', contentType: 'application/json', headers, body: JSON.stringify(Object.assign({}, b, { stream: false })), throw: false });
    if (signal && signal.aborted) throw Object.assign(new Error('stopped'), { name: 'AbortError' }); // requestUrl can't be cancelled
    if (r.status >= 200 && r.status < 300) return { streamed: false, json: r.json };
    let j = null; try { j = r.json; } catch (_) { /* ignore */ }
    return { error: { status: r.status, msg: errorText(j, r.text) } };
  };
  let out = await attempt(body);
  if (out.error && out.error.status === 400 && 'temperature' in body && /temperature/i.test(out.error.msg)) {
    const b = Object.assign({}, body); delete b.temperature;
    out = await attempt(b);
  }
  if (out.error) throw Object.assign(new Error(apiErrorMessage(providerName, out.error.status, out.error.msg)), { status: out.error.status, raw: out.error.msg });
  return out;
}

/**
 * @typedef {object} ChatOptions
 * @property {(text: string) => void} [onToken]
 * @property {AbortSignal} [signal]
 * @property {any[]} [tools]
 * @property {number} [temperature]
 * @property {boolean} [stream]
 * @property {any} [think]
 * @property {number} [maxTokens]
 */

export async function getJson(providerName, url, headers) {
  const r = await requestUrl({ url, method: 'GET', headers, throw: false });
  if (r.status >= 200 && r.status < 300) return r.json;
  let j = null; try { j = r.json; } catch (_) { /* ignore */ }
  throw Object.assign(new Error(apiErrorMessage(providerName, r.status, errorText(j, r.text))), { status: r.status });
}

export class OllamaProvider {
  constructor(plugin) { this.plugin = plugin; this.id = 'ollama'; this.name = 'Ollama'; this.capsCache = new Map(); }
  get base() { return normalizeUrl(this.plugin.settings.ollamaUrl); }
  get usable() { return !!this.base; }
  get cloud() { return !!this.base && !isLocalUrl(this.base); }

  async listModels() {
    const tags = await getJson(this.name, this.base + '/api/tags');
    const models = (tags && tags.models) || [];
    return Promise.all(models.map(async (m) => {
      let caps = await this.caps(m.name);
      if (!caps) caps = guessCaps(m.name).filter((c) => c !== 'tools'); // older Ollama: guess, don't promise tools
      return { name: m.name, caps, size: m.size || 0, capsKnown: true, cloud: isOllamaCloudModel(m.name, m) };
    }));
  }

  async caps(model) {
    const key = `${this.base}|${model}`;
    if (this.capsCache.has(key)) return this.capsCache.get(key);
    let caps = null;
    try {
      const r = await requestUrl({ url: this.base + '/api/show', method: 'POST', contentType: 'application/json', body: JSON.stringify({ model }), throw: false });
      if (r.status === 200 && Array.isArray(r.json.capabilities)) caps = r.json.capabilities;
    } catch (_) { /* ignore */ }
    this.capsCache.set(key, caps);
    return caps;
  }

  /** How long Ollama keeps a model loaded after a request, as a request field. */
  keepAlive() {
    const keep = Number(this.plugin.settings.keepAliveMinutes);
    return Number.isFinite(keep) ? { keep_alive: keep < 0 ? -1 : `${Math.round(keep)}m` } : {};
  }

  async embed(model, texts) {
    const res = await requestUrl({
      url: this.base + '/api/embed', method: 'POST', contentType: 'application/json',
      body: JSON.stringify({ model, input: texts, truncate: true, ...this.keepAlive() }), throw: false,
    });
    if (res.status === 404 && !/model/i.test(res.text || '')) {
      // Older Ollama without /api/embed: fall back to one-at-a-time endpoint.
      const out = [];
      for (const t of texts) {
        const r = await requestUrl({ url: this.base + '/api/embeddings', method: 'POST', contentType: 'application/json', body: JSON.stringify({ model, prompt: t, ...this.keepAlive() }), throw: false });
        if (r.status !== 200) throw new Error(`Embedding failed (${r.status}): ${r.text}`);
        out.push(r.json.embedding);
      }
      return out;
    }
    if (res.status !== 200) {
      let j = null; try { j = res.json; } catch (_) { /* ignore */ }
      throw new Error(`Embedding failed (${res.status}): ${errorText(j, res.text)}`);
    }
    return res.json.embeddings;
  }

  toWire(messages) {
    return messages.map((m) => {
      const o = { role: m.role, content: m.content || '' };
      if (m.images && m.images.length) o.images = m.images;
      if (m.tool_calls) o.tool_calls = m.tool_calls.map((c) => ({ function: { name: c.function.name, arguments: parseToolArgs(c.function.arguments) } }));
      if (m.role === 'tool' && m.tool_name) o.tool_name = m.tool_name;
      return o;
    });
  }

  /**
   * @param {string} model
   * @param {any[]} messages
   * @param {ChatOptions} [opts]
   */
  async chat(model, messages, { onToken = () => {}, signal, tools, temperature, stream = true, think, maxTokens } = {}) {
    const body = { model, messages: this.toWire(messages), stream: true, options: {} };
    // Cloud models run with their own context size; num_ctx is for models loaded on this computer.
    const cloud = typeof this.plugin.isOllamaCloudRef === 'function' ? this.plugin.isOllamaCloudRef(makeRef(this.id, model)) : isOllamaCloudModel(model);
    if (!cloud) body.options.num_ctx = Number(this.plugin.settings.numCtx);
    if (temperature != null) body.options.temperature = Number(temperature);
    if (maxTokens) body.options.num_predict = maxTokens;
    if (tools && tools.length) body.tools = tools;
    // Only sent for models that can think; Ollama then returns the reasoning in a separate field.
    if (typeof think === 'boolean') body.think = think;
    // gpt-oss can't switch thinking off (Ollama ignores false); "low" is the least it does.
    if (think === false && /gpt-oss/i.test(model)) body.think = 'low';
    // Keeping the model loaded keeps its prompt cache: the unchanged start of the prompt
    // (instructions + tools + earlier messages) isn't processed again on the next message.
    Object.assign(body, this.keepAlive());
    let out;
    try {
      out = await postJson(this.name, this.base + '/api/chat', {}, body, { signal, stream });
    } catch (e) {
      if (/does not support tools/i.test(e.raw || e.message)) {
        e.message += `\nThe model "${model}" can't use tools, so it can't edit notes. Turn off "Allow edits" or use a tool-capable model such as qwen3, llama3.1, mistral-nemo or qwen2.5.`;
      }
      throw e;
    }
    if (!out.streamed) {
      const m = out.json.message || {};
      const content = (m.thinking ? `<think>${m.thinking}</think>` : '') + (m.content || '');
      if (content) onToken(content);
      return { content, toolCalls: (m.tool_calls || []).map((c) => ({ function: c.function })) };
    }
    let full = '';
    const toolCalls = [];
    // Reasoning is passed on wrapped in <think>…</think>: shown folded, kept out of the history.
    let inThink = false;
    const emit = (t) => { full += t; onToken(t); };
    for await (const line of readLines(out.res)) {
      if (!line.trim()) continue;
      let obj; try { obj = JSON.parse(line); } catch (_) { continue; }
      if (obj.error) throw new Error(obj.error);
      const m = obj.message || {};
      if (m.thinking) { if (!inThink) { emit('<think>'); inThink = true; } emit(m.thinking); }
      if (m.content) { if (inThink) { emit('</think>'); inThink = false; } emit(m.content); }
      if (Array.isArray(m.tool_calls)) toolCalls.push(...m.tool_calls.map((c) => ({ function: c.function })));
    }
    if (inThink) emit('</think>');
    return { content: full, toolCalls };
  }
}

export class OpenAIProvider {
  constructor(plugin, ep) { this.plugin = plugin; this.ep = ep; this.id = ep.id; }
  get name() {
    if (this.ep.name) return this.ep.name;
    try { return new URL(this.base).host; } catch (_) { return 'OpenAI-compatible'; }
  }
  get base() { return normalizeUrl(this.ep.baseUrl); }
  get key() { return this.plugin.endpointKey(this.ep).trim(); }
  get local() { return isLocalUrl(this.base); }
  /** Any URL works; the API key is optional (sent only when filled in). */
  get usable() { return !!this.base; }
  get cloud() { return !this.local; }
  headers() { return this.key ? { Authorization: `Bearer ${this.key}` } : {}; }

  async listModels() {
    const extra = String(this.ep.extraModels || '').split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
    let listed = [];
    let error = null;
    try {
      const j = await getJson(this.name, this.base + '/models', this.headers());
      listed = (j.data || j.models || []).map((m) => {
        const id = String(m.id || m.name || '').replace(/^models\//, '');
        let caps = guessCaps(id);
        const arch = m.architecture;
        if (arch && Array.isArray(arch.input_modalities)) {
          // OpenRouter describes each model.
          caps = /embed/i.test(id) ? ['embedding'] : [];
          if (!caps.length && (arch.output_modalities || ['text']).includes('text')) caps.push('completion');
          if (caps.includes('completion') && Array.isArray(m.supported_parameters) && m.supported_parameters.includes('tools')) caps.push('tools');
          if (caps.includes('completion') && arch.input_modalities.includes('image')) caps.push('vision');
        }
        return { name: id, caps };
      }).filter((m) => m.name);
    } catch (e) {
      if (!extra.length) throw e;
      error = e;
    }
    for (const id of extra) if (!listed.some((m) => m.name === id)) listed.push({ name: id, caps: guessCaps(id) });
    if (error) /** @type {any} */ (listed).partialError = error.message;
    return listed;
  }

  async embed(model, texts) {
    const r = await requestUrl({
      url: this.base + '/embeddings', method: 'POST', contentType: 'application/json', headers: this.headers(),
      body: JSON.stringify({ model, input: texts }), throw: false,
    });
    if (r.status < 200 || r.status >= 300) {
      let j = null; try { j = r.json; } catch (_) { /* ignore */ }
      throw new Error(apiErrorMessage(this.name, r.status, errorText(j, r.text)));
    }
    const data = (r.json.data || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));
    if (data.length !== texts.length) throw new Error(`${this.name} returned ${data.length} embeddings for ${texts.length} texts.`);
    return data.map((d) => d.embedding);
  }

  /**
   * Rerank documents for a query with a reranking model (llama.cpp server, vLLM, Infinity,
   * LocalAI, TEI-compatible …): POST {base}/rerank. Returns relevance scores in document order.
   */
  async rerank(model, query, documents) {
    const body = JSON.stringify({ model, query, documents, top_n: documents.length, return_documents: false });
    const urls = [this.base + '/rerank'];
    if (/\/v1$/.test(this.base)) urls.push(this.base.replace(/\/v1$/, '') + '/rerank');
    let last = null;
    for (const url of urls) {
      const r = await requestUrl({ url, method: 'POST', contentType: 'application/json', headers: this.headers(), body, throw: false });
      if (r.status === 404) { last = r; continue; }
      if (r.status < 200 || r.status >= 300) {
        let j = null; try { j = r.json; } catch (_) { /* ignore */ }
        throw new Error(apiErrorMessage(this.name, r.status, errorText(j, r.text)));
      }
      const results = (r.json && (r.json.results || r.json.data)) || [];
      const scores = new Array(documents.length).fill(-Infinity);
      for (const x of results) if (x && Number.isInteger(x.index) && x.index < documents.length) scores[x.index] = Number(x.relevance_score ?? x.score ?? 0);
      return scores;
    }
    throw new Error(`${this.name} has no rerank endpoint (HTTP ${last ? last.status : '?'} for /rerank).`);
  }

  toWire(messages) {
    return messages.map((m) => {
      if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content || '') };
      if (m.role === 'assistant') {
        const o = { role: 'assistant', content: m.content || '' };
        if (m.tool_calls && m.tool_calls.length) {
          o.tool_calls = m.tool_calls.map((c) => ({
            id: c.id, type: 'function',
            function: { name: c.function.name, arguments: typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments || {}) },
          }));
        }
        return o;
      }
      if (m.role === 'user' && m.images && m.images.length) {
        return {
          role: 'user',
          content: [
            { type: 'text', text: m.content || '' },
            ...m.images.map((b64) => ({ type: 'image_url', image_url: { url: `data:${mimeFromB64(b64)};base64,${b64}` } })),
          ],
        };
      }
      return { role: m.role, content: m.content || '' };
    });
  }

  /**
   * @param {string} model
   * @param {any[]} messages
   * @param {ChatOptions} [opts]
   */
  async chat(model, messages, { onToken = () => {}, signal, tools, temperature, stream = true, think, maxTokens } = {}) {
    const body = { model, messages: this.toWire(messages), stream: true };
    if (temperature != null) body.temperature = Number(temperature);
    if (maxTokens) body.max_tokens = maxTokens;
    if (tools && tools.length) body.tools = tools;
    // llama.cpp, vLLM and LM Studio pass this to the model's chat template (Qwen and others).
    if (typeof think === 'boolean') body.chat_template_kwargs = { enable_thinking: think };
    let out;
    try {
      try {
        out = await postJson(this.name, this.base + '/chat/completions', this.headers(), body, { signal, stream });
      } catch (e) {
        if (!body.chat_template_kwargs || !/chat_template_kwargs|unrecognized|unknown|extra/i.test(e.raw || e.message)) throw e;
        delete body.chat_template_kwargs; // server doesn't know it: use the model's default
        out = await postJson(this.name, this.base + '/chat/completions', this.headers(), body, { signal, stream });
      }
    } catch (e) {
      if (tools && /tool|function/i.test(e.raw || '') && /support|not allowed|unsupported|invalid/i.test(e.raw || '')) {
        e.message += `\n"${model}" may not support tools. Turn off "Allow edits" or pick another model.`;
      }
      throw e;
    }
    if (!out.streamed) {
      const m = (out.json.choices && out.json.choices[0] && out.json.choices[0].message) || {};
      const reasoning = m.reasoning_content || m.reasoning || '';
      const content = (reasoning ? `<think>${reasoning}</think>` : '') + (typeof m.content === 'string' ? m.content : '');
      if (content) onToken(content);
      return {
        content,
        toolCalls: (m.tool_calls || []).map((c) => ({ id: c.id, function: { name: c.function.name, arguments: parseToolArgs(c.function.arguments) } })),
      };
    }
    let full = '';
    const calls = [];
    let inThink = false;
    for await (const line of readLines(out.res)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') break;
      let obj; try { obj = JSON.parse(data); } catch (_) { continue; }
      if (obj.error) throw new Error(apiErrorMessage(this.name, 500, errorText(obj, data)));
      const delta = (obj.choices && obj.choices[0] && obj.choices[0].delta) || {};
      const reasoning = delta.reasoning_content || delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) {
        if (!inThink) { full += '<think>'; onToken('<think>'); inThink = true; }
        full += reasoning; onToken(reasoning);
      }
      if (typeof delta.content === 'string' && delta.content) {
        if (inThink) { full += '</think>'; onToken('</think>'); inThink = false; }
        full += delta.content; onToken(delta.content);
      }
      (delta.tool_calls || []).forEach((tc, i) => {
        const idx = tc.index != null ? tc.index : calls.length ? (tc.id && !calls.some((c) => c.id === tc.id) ? calls.length : calls.length - 1) : i;
        const c = calls[idx] || (calls[idx] = { id: '', name: '', args: '' });
        if (tc.id) c.id = tc.id;
        if (tc.function && tc.function.name) c.name = tc.function.name;
        if (tc.function && tc.function.arguments != null) {
          c.args += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
        }
      });
    }
    if (inThink) { full += '</think>'; onToken('</think>'); }
    return {
      content: full,
      toolCalls: calls.filter((c) => c && c.name).map((c) => ({ id: c.id, function: { name: c.name, arguments: parseToolArgs(c.args) } })),
    };
  }
}
