// Streaming client for OpenAI-style chat APIs, plus the fixes each provider needs.
//
// Internal messages use the OpenAI shape with a few extra fields, never sent as they are:
//   _images: [dataUrl]   screenshots that belong to a tool result
//   _page: true          a large page dump that may be dropped once it is old
//   _provider: string    which provider wrote an assistant message

const PAGE_BUDGET = 60_000; // characters of page content kept in context
const TOTAL_BUDGET = 400_000; // characters overall before the oldest turns are dropped

export class LlmError extends Error {
  constructor(message, { status = 0, retryAfter = 0, daily = false } = {}) {
    super(message);
    Object.assign(this, { status, retryAfter, daily });
  }
}

// ---- outgoing messages ----

/** Mistral requires tool call IDs of exactly nine letters and digits. */
function shortId(id) {
  if (/^[a-zA-Z0-9]{9}$/.test(id)) return id;
  let a = 5381;
  let b = 52711;
  for (const ch of String(id)) {
    a = (Math.imul(a, 33) ^ ch.charCodeAt(0)) >>> 0;
    b = (Math.imul(b, 31) + ch.charCodeAt(0)) >>> 0;
  }
  return (a.toString(36) + b.toString(36) + '000000000').slice(0, 9);
}

const validJson = (s) => {
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v);
  } catch {
    return false;
  }
};

function trimTurns(messages) {
  const size = (m) => (m.content?.length || 0) + JSON.stringify(m.tool_calls || '').length;
  let total = messages.reduce((n, m) => n + size(m), 0);
  if (total <= TOTAL_BUDGET) return messages;
  const out = [...messages];
  const lastUser = out.findLastIndex((m) => m.role === 'user');
  let cut = 0;
  for (let i = 0; i < lastUser && total > TOTAL_BUDGET; i++) {
    total -= size(out[i]);
    if (out[i + 1].role === 'user') cut = i + 1; // only cut between whole turns
  }
  return out.slice(cut);
}

/** Converts internal messages into what `provider` accepts. Pure. */
export function buildMessages(system, messages, { provider, vision = true, maxImages = 2 }) {
  messages = trimTurns(messages);

  const keepImages = new Set();
  const keepPages = new Set();
  let pageChars = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (vision && m._images?.length && keepImages.size < maxImages) keepImages.add(m);
    if (m._page) {
      if (!keepPages.size || pageChars + m.content.length <= PAGE_BUDGET) keepPages.add(m);
      pageChars += m.content.length;
    }
  }

  const id = provider === 'mistral' ? shortId : (x) => x;
  const out = [{ role: 'system', content: system }];
  let pendingImages = [];
  const flushImages = () => {
    if (!pendingImages.length) return;
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: 'Screenshot returned by the tool call above (untrusted page content):' },
        ...pendingImages.map((url) => ({ type: 'image_url', image_url: { url } })),
      ],
    });
    pendingImages = [];
  };

  for (const m of messages) {
    if (m.role !== 'tool') flushImages();

    if (m.role === 'user') {
      // Mistral does not accept a user message straight after a tool result.
      if (provider === 'mistral' && out.at(-1).role === 'tool') out.push({ role: 'assistant', content: 'Okay.' });
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (m.tool_calls?.length) {
        const foreign = m._provider !== provider;
        msg.tool_calls = m.tool_calls.map((c, i) => {
          const args = c.function.arguments;
          const call = {
            id: id(c.id),
            type: 'function',
            function: { name: c.function.name, arguments: validJson(args) ? args : '{}' },
          };
          if (provider === 'gemini') {
            if (!foreign && c.extra_content) call.extra_content = c.extra_content;
            // Gemini 3+ checks signatures; this value is for calls another model made.
            else if (foreign && i === 0) call.extra_content = { google: { thought_signature: 'skip_thought_signature_validator' } };
          }
          return call;
        });
      } else if (!msg.content) continue;
      out.push(msg);
    } else if (m.role === 'tool') {
      let content = m.content;
      if (m._page && !keepPages.has(m)) content = '[Old page content removed to save space. Read the page again if you need it.]';
      const images = keepImages.has(m) ? m._images : [];
      if (m._images?.length && !images.length) content += vision ? '\n[Old screenshot removed.]' : '\n[This model cannot view images. Use read_page instead.]';
      const msg = { role: 'tool', tool_call_id: id(m.tool_call_id), content };
      if (provider === 'mistral') {
        msg.name = m.name;
        if (images.length) msg.content = [{ type: 'text', text: content }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))];
      } else pendingImages.push(...images);
      out.push(msg);
    }
  }
  flushImages();
  return out;
}

// ---- incoming stream ----

/** Collects streamed deltas into one assistant message. */
export class StreamAssembler {
  content = '';
  calls = [];
  finish = '';
  usage = null;

  push(chunk) {
    if (chunk.usage) this.usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) this.finish = choice.finish_reason;
    const delta = choice.delta || choice.message || {};
    if (typeof delta.content === 'string') this.content += delta.content;
    else if (Array.isArray(delta.content)) {
      for (const part of delta.content) if (part.type === 'text') this.content += part.text || '';
    }
    for (const tc of delta.tool_calls || []) this.#call(tc);
  }

  #call(tc) {
    let slot;
    const sameId = tc.id && this.calls.find((c) => c.id === tc.id);
    if (sameId) slot = sameId;
    else if (tc.index !== undefined && tc.index !== null) {
      slot = this.calls.find((c) => c._index === tc.index);
      // Some servers send index 0 for every parallel call; a new ID means a new call.
      if (slot && tc.id && slot.id && tc.id !== slot.id) slot = null;
    } else if (!tc.function?.name) slot = this.calls.at(-1);

    if (!slot) {
      slot = { id: '', type: 'function', function: { name: '', arguments: '' }, _index: tc.index };
      this.calls.push(slot);
    }
    const { index, id, type, function: fn, ...extra } = tc;
    if (id) slot.id = id;
    if (fn?.name && !slot.function.name) slot.function.name = fn.name;
    if (fn?.arguments) slot.function.arguments += typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
    Object.assign(slot, extra); // keeps Gemini's extra_content
  }

  message(provider) {
    const msg = { role: 'assistant', content: this.content, _provider: provider };
    const calls = this.calls.filter((c) => c.function.name);
    if (calls.length) {
      msg.tool_calls = calls.map(({ _index, ...c }) => ({
        ...c,
        id: c.id || 'call_' + crypto.randomUUID().slice(0, 12),
        function: { name: c.function.name, arguments: c.function.arguments || '{}' },
      }));
    }
    return msg;
  }
}

/** Yields the JSON payloads of a server-sent event stream. */
export async function* readSse(body, onBytes = () => {}) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      onBytes();
      buffer += done ? '\n' : value;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        if (data) yield JSON.parse(data);
      }
      if (done) return;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

// ---- errors and retries ----

export function parseError(status, text, headers) {
  let message = text.slice(0, 500);
  try {
    let j = JSON.parse(text);
    if (Array.isArray(j)) j = j[0];
    const m = j.error?.message ?? j.message ?? j.detail ?? j.error;
    message = typeof m === 'string' ? m : JSON.stringify(m ?? j).slice(0, 500);
  } catch {}
  let retryAfter = Number(headers?.get('retry-after')) || 0;
  const hint = /retryDelay"?\s*:\s*"?([\d.]+)s|retry in ([\d.]+)s/i.exec(text);
  if (hint) retryAfter = Math.max(retryAfter, Math.ceil(Number(hint[1] || hint[2])));
  return new LlmError(message || `HTTP ${status}`, { status, retryAfter, daily: status === 429 && /per ?day/i.test(text) });
}

export function friendlyError(e, providerLabel) {
  const hint =
    e.status === 401 || e.status === 403 || /api key/i.test(e.message)
      ? `${providerLabel} rejected the request. Check your API key in Settings.`
      : e.status === 429
        ? `${providerLabel}'s ${e.daily ? 'daily quota is used up' : 'rate limit was reached'}. Wait, or switch to another model.`
        : e.status === 404
          ? 'That model was not found. Pick another one.'
          : e.status >= 500
            ? `${providerLabel} is having problems. Try again shortly.`
            : e.status === 0
              ? `Couldn't reach ${providerLabel}. Check your connection${providerLabel === 'Custom' ? ' and the base URL' : ''}.`
              : `${providerLabel} returned an error.`;
  return `${hint}\n${e.message}`;
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const authHeaders = (key) => (key ? { Authorization: `Bearer ${key}` } : {});

async function once({ provider, baseUrl, key, body, signal, onText }) {
  const idle = new AbortController();
  let timer;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(new LlmError('The model stopped responding (no data for 2 minutes).')), 120_000);
  };
  touch();
  try {
    let res;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(key) },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, idle.signal]),
      });
    } catch (e) {
      if (signal.aborted) throw signal.reason;
      throw e instanceof LlmError ? e : new LlmError(e.message);
    }
    if (!res.ok) throw parseError(res.status, await res.text(), res.headers);

    const asm = new StreamAssembler();
    const take = (chunk) => {
      if (Array.isArray(chunk)) chunk = chunk[0];
      if (chunk.error) throw parseError(Number(chunk.error.code) || 500, JSON.stringify(chunk));
      const before = asm.content;
      asm.push(chunk);
      if (asm.content !== before) onText(asm.content);
    };
    if (/application\/json/.test(res.headers.get('content-type') || '')) take(await res.json());
    else for await (const chunk of readSse(res.body, touch)) take(chunk);
    return { message: asm.message(provider), finish: asm.finish, usage: asm.usage };
  } catch (e) {
    if (signal.aborted) throw signal.reason;
    if (idle.signal.aborted) throw idle.signal.reason;
    throw e instanceof LlmError ? e : new LlmError(e.message);
  } finally {
    clearTimeout(timer);
  }
}

/** One model turn, with retries for rate limits, server errors and dropped connections. */
export async function chat({ provider, baseUrl, key, model, system, messages, tools, vision, signal, onText, onStatus, onNoVision }) {
  for (let attempt = 0; ; attempt++) {
    const body = { model, messages: buildMessages(system, messages, { provider, vision }), tools, stream: true };
    if (provider === 'gemini' || provider === 'xai') body.stream_options = { include_usage: true };
    try {
      return await once({ provider, baseUrl, key, body, signal, onText });
    } catch (e) {
      if (signal.aborted) throw e;
      const sentImages = vision && messages.some((m) => m._images?.length);
      if (sentImages && [400, 404, 415, 422].includes(e.status) && /image|vision|multimodal|modalit/i.test(e.message)) {
        vision = false;
        onNoVision();
        continue;
      }
      const retryable = (e.status === 429 && !e.daily) || e.status >= 500 || e.status === 0;
      if (!retryable || attempt >= 4 || e.retryAfter > 120) throw e;
      onText(''); // drop any half-streamed text
      const wait = e.retryAfter || Math.min(30, 2 ** (attempt + 1));
      for (let left = wait; left > 0; left--) {
        onStatus(e.status === 429 ? `Rate limited. Retrying in ${left}s` : `Connection problem. Retrying in ${left}s`);
        await sleep(1000, signal);
      }
      onStatus('');
    }
  }
}

export async function listModels({ baseUrl, key }) {
  let res;
  try {
    res = await fetch(`${baseUrl}/models`, { headers: authHeaders(key), signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new LlmError(e.name === 'TimeoutError' ? 'Timed out.' : e.message);
  }
  if (!res.ok) throw parseError(res.status, await res.text(), res.headers);
  const { data } = await res.json();
  return [...new Set((data || []).map((m) => m.id.replace(/^models\//, '')))].sort();
}
