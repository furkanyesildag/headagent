// The screen agent's model: anything that can look at a screenshot and answer in text.
//
//   anthropic:<model>         Anthropic Messages API          ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN)
//   openai:<model>            OpenAI Chat Completions         OPENAI_API_KEY (OPENAI_BASE_URL to point elsewhere)
//   gemini:<model>            Google Gemini API               GEMINI_API_KEY or GOOGLE_API_KEY
//   openrouter:<vendor/model> OpenRouter                      OPENROUTER_API_KEY
//   ollama:<model> · lmstudio:<model> · vllm:<model>          local servers, no key
//   openai-compatible:<model> any OpenAI-compatible server    HEADAGENT_SCREEN_BASE_URL (+ HEADAGENT_SCREEN_API_KEY)
//   claude[:<model>] · codex[:<model>]                        an agent CLI you are signed in to: no API key, slower
//   fake:<replies.json>                                       scripted answers (tests)
//
// `vendor/model` works as well as `vendor:model`, which is how a team member names it
// (screen@anthropic/claude-opus-5-6). Plain fetch: no SDKs, no dependencies.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TIERS } from './png.js';

export const VENDORS = ['anthropic', 'openai', 'gemini', 'openrouter', 'ollama', 'lmstudio', 'vllm', 'openai-compatible', 'claude', 'codex', 'fake'];
const ALIAS = { google: 'gemini', 'claude-code': 'claude', local: 'ollama' };

const DEFAULT_MODEL = {
  anthropic: 'claude-opus-5-6',
  openai: 'gpt-5.5',
  gemini: 'gemini-3-pro',
};

const BASE = {
  openai: (env) => env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
  openrouter: () => 'https://openrouter.ai/api/v1',
  ollama: (env) => `${(env.OLLAMA_HOST && /^https?:/.test(env.OLLAMA_HOST) ? env.OLLAMA_HOST : `http://${env.OLLAMA_HOST || '127.0.0.1:11434'}`).replace(/\/$/, '')}/v1`,
  lmstudio: (env) => env.LMSTUDIO_BASE_URL || 'http://127.0.0.1:1234/v1',
  vllm: (env) => env.VLLM_BASE_URL || 'http://127.0.0.1:8000/v1',
  'openai-compatible': (env) => env.HEADAGENT_SCREEN_BASE_URL,
};
const KEY = {
  openai: (env) => env.OPENAI_API_KEY,
  openrouter: (env) => env.OPENROUTER_API_KEY,
  'openai-compatible': (env) => env.HEADAGENT_SCREEN_API_KEY,
};

/** "anthropic:claude-opus-5-6" / "openrouter/anthropic/claude-haiku-5-5" / "claude" → { vendor, model }. */
export function parseBrain(spec) {
  const s = String(spec || '').trim();
  if (!s) return null;
  const m = s.match(/^([a-z][a-z-]*)(?:[:/](.+))?$/i);
  const vendor = m && (ALIAS[m[1].toLowerCase()] || m[1].toLowerCase());
  if (!vendor || !VENDORS.includes(vendor)) throw new Error(`Unknown screen model "${s}". Use vendor:model with a vendor of ${VENDORS.filter((v) => v !== 'fake').join(', ')} (e.g. anthropic:claude-opus-5-6, ollama:qwen2.5vl, or claude to use your Claude Code sign-in).`);
  const model = m[2]?.trim() || DEFAULT_MODEL[vendor] || null;
  if (!model && !['claude', 'codex', 'fake'].includes(vendor)) throw new Error(`Say which ${vendor} model to use, e.g. ${vendor}:<model>.`);
  return { vendor, model };
}

export const brainLabel = (b) => (b ? `${b.vendor}${b.model ? `:${b.model}` : ''}` : 'none');

/**
 * The model to use when none is named: your config, then this repo's, then whatever key is in the
 * environment, then an agent CLI on PATH. Returns null when there is nothing to use.
 */
export function defaultBrain({ env = process.env, config = null, manifest = null, has = () => false } = {}) {
  const named = env.HEADAGENT_SCREEN_MODEL || config?.screen?.model || manifest?.screen?.model;
  if (named) return parseBrain(named);
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return parseBrain('anthropic');
  if (env.OPENAI_API_KEY) return parseBrain('openai');
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) return parseBrain('gemini');
  if (env.OPENROUTER_API_KEY) return parseBrain('openrouter:anthropic/claude-opus-5-6');
  if (has('claude')) return parseBrain('claude');
  if (has('codex')) return parseBrain('codex');
  return null;
}

/**
 * How big a screenshot this model takes without resizing it (its coordinates then match ours).
 * Claude 4.7 and later read up to 2576 px; everyone else gets the standard size.
 */
export function imageTier(b) {
  const m = String(b?.model || '');
  if (b?.vendor === 'anthropic' || (b?.vendor === 'openrouter' && /anthropic\//.test(m))) {
    const v = m.match(/claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d+))?/);
    if (v && (Number(v[1]) > 4 || (Number(v[1]) === 4 && Number(v[2] || 0) >= 7))) return TIERS.high;
  }
  return TIERS.standard;
}

/** A model API said no (or could not be reached). `status` is the HTTP status when there was one. */
export class BrainError extends Error {
  constructor(message, { status, retryable } = {}) { super(message); if (status) this.status = status; if (retryable) this.retryable = true; }
}

const RETRYABLE = (status) => status === 429 || status >= 500;
const abortError = () => { const e = new Error('The operation was aborted.'); e.name = 'AbortError'; return e; };
/** Sleep that a signal can cut short (it then throws AbortError). */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => { signal?.removeEventListener?.('abort', stop); resolve(); }, ms);
    const stop = () => { clearTimeout(t); reject(abortError()); };
    signal?.addEventListener?.('abort', stop, { once: true });
  });
}

async function send(fetchFn, url, headers, body, signal) {
  try {
    return await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (e.name === 'AbortError' || signal?.aborted) throw e.name === 'AbortError' ? e : abortError();
    throw new BrainError(`Could not reach ${new URL(url).host}: ${e.message}`);
  }
}

function httpError(url, res, text) {
  let j = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  const msg = j?.error?.message || j?.error || j?.message || text.slice(0, 300);
  return new BrainError(`${new URL(url).host} answered ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`, { status: res.status, retryable: RETRYABLE(res.status) });
}

/** POST a JSON body and read a JSON answer; a non-2xx answer throws a BrainError carrying the status. */
export async function postJson(fetchFn, url, headers, body, signal) {
  const res = await send(fetchFn, url, headers, body, signal);
  const text = await res.text();
  if (!res.ok) throw httpError(url, res, text);
  let j = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!j) throw new BrainError(`${new URL(url).host} did not answer with JSON.`);
  return j;
}

/** The request each API expects, for a system prompt, a PNG and a text (exported for tests). */
export function buildRequest(b, { system, text, png, env = process.env, stream = false }) {
  // No screenshot (a decision about a spoken line or a command): text only.
  const b64 = png ? Buffer.from(png).toString('base64') : null;
  if (b.vendor === 'anthropic') {
    const headers = { 'anthropic-version': '2023-06-01' };
    if (env.ANTHROPIC_API_KEY) headers['x-api-key'] = env.ANTHROPIC_API_KEY;
    else if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`;
    else throw new BrainError('anthropic: set ANTHROPIC_API_KEY (or use --model claude to go through your Claude Code sign-in).');
    const body = {
      model: b.model,
      max_tokens: 16000,
      system,
      messages: [{ role: 'user', content: [...(b64 ? [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } }] : []), { type: 'text', text }] }],
    };
    if (stream) body.stream = true;
    // Claude 5 models can decline a request; with the server-side fallback the API retries on another model.
    if (/^claude-(opus-5|sonnet-5-([5-9]|[1-9][0-9])|fable-5)/.test(b.model)) {
      headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
      body.fallbacks = 'default';
    }
    return { url: `${(env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '')}/v1/messages`, headers, body };
  }
  if (b.vendor === 'gemini') {
    const key = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
    if (!key) throw new BrainError('gemini: set GEMINI_API_KEY.');
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(b.model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
      headers: { 'x-goog-api-key': key },
      body: {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [...(b64 ? [{ inline_data: { mime_type: 'image/png', data: b64 } }] : []), { text }] }],
      },
    };
  }
  // OpenAI and everything that speaks its Chat Completions API.
  const base = BASE[b.vendor]?.(env);
  if (!base) throw new BrainError(`${b.vendor}: set HEADAGENT_SCREEN_BASE_URL to the server's /v1 URL.`);
  const key = KEY[b.vendor]?.(env);
  if (['openai', 'openrouter'].includes(b.vendor) && !key) throw new BrainError(`${b.vendor}: set ${b.vendor === 'openai' ? 'OPENAI_API_KEY' : 'OPENROUTER_API_KEY'}.`);
  return {
    url: `${base.replace(/\/$/, '')}/chat/completions`,
    headers: key ? { authorization: `Bearer ${key}` } : {},
    body: {
      model: b.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: [{ type: 'text', text }, ...(b64 ? [{ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } }] : [])] },
      ],
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    },
  };
}

/** Text and token counts out of each API's answer (exported for tests). */
export function readResponse(vendor, j) {
  if (vendor === 'anthropic') {
    if (j.stop_reason === 'refusal') throw new BrainError(`The model declined this screen${j.stop_details?.explanation ? `: ${j.stop_details.explanation}` : '.'}`);
    const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const u = j.usage || {};
    return { text, usage: { inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), outputTokens: u.output_tokens || 0 } };
  }
  if (vendor === 'gemini') {
    const text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    if (!text && j.promptFeedback?.blockReason) throw new BrainError(`Gemini blocked this screen (${j.promptFeedback.blockReason}).`);
    const u = j.usageMetadata || {};
    return { text, usage: { inputTokens: u.promptTokenCount || 0, outputTokens: u.candidatesTokenCount || 0 } };
  }
  const msg = j.choices?.[0]?.message?.content;
  const text = Array.isArray(msg) ? msg.map((p) => p.text || '').join('') : msg || '';
  const u = j.usage || {};
  return { text, usage: { inputTokens: u.prompt_tokens || 0, outputTokens: u.completion_tokens || 0, ...(typeof u.cost === 'number' ? { costUsd: u.cost } : {}) } };
}

// ------------------------------------------------------------------ streaming

/**
 * An incremental Server-Sent Events parser. feed(chunk) takes text or bytes, in pieces split
 * anywhere (mid-line, mid-character, between \r and \n), and returns the events completed by it:
 * [{ event, data }] (event is '' when the stream names none; data lines are joined with \n).
 * end() returns a last event the stream did not close with a blank line.
 */
export function sseEvents() {
  const decoder = new TextDecoder();
  let buf = '';
  let event = '';
  let data = [];
  const out = [];
  const dispatch = () => {
    if (data.length) out.push({ event, data: data.join('\n') });
    event = ''; data = [];
  };
  const line = (l) => {
    if (l === '') return dispatch();
    if (l.startsWith(':')) return; // a comment (keep-alive)
    const i = l.indexOf(':');
    const field = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? '' : l.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  };
  return {
    feed(chunk) {
      buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      // A \r at the very end may be the first half of \r\n: keep it for the next chunk.
      const parts = buf.split(/\r\n|\n|\r(?!$)/);
      buf = parts.pop();
      for (const p of parts) line(p);
      return out.splice(0);
    },
    end() {
      buf += decoder.decode();
      if (buf) { for (const p of buf.split(/\r\n|\n|\r/)) line(p); buf = ''; }
      dispatch();
      return out.splice(0);
    },
  };
}

/**
 * Turns streamed text into whole lines: push(delta) calls onLine(line) for every line it completes
 * (without its \n or \r\n); flush() hands over the last line when the text did not end with a newline.
 */
export function lineSplitter(onLine) {
  let buf = '';
  return {
    push(delta) {
      if (!delta) return;
      buf += delta;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        onLine(l.endsWith('\r') ? l.slice(0, -1) : l);
      }
    },
    flush() {
      const l = buf.endsWith('\r') ? buf.slice(0, -1) : buf;
      buf = '';
      if (l) onLine(l);
    },
  };
}

const declined = (explanation) => new BrainError(`The model declined this screen${explanation ? `: ${explanation}` : '.'}`);

/** Per-API reading of stream events: take(event) → the text it adds; usage as it is known; done at the end. */
function streamReader(vendor, host) {
  const usage = { inputTokens: 0, outputTokens: 0 };
  const r = { usage, done: false };
  const parse = (data) => { try { return JSON.parse(data); } catch { return null; } };
  if (vendor === 'anthropic') {
    r.take = ({ event, data }) => {
      const j = parse(data);
      if (!j) return '';
      const type = j.type || event;
      if (type === 'error') {
        const err = j.error || {};
        throw new BrainError(`${host} stream failed: ${err.type ? `${err.type}: ` : ''}${err.message || 'error'}`, { retryable: /overloaded|rate_limit|api_error/.test(err.type || '') });
      }
      if (type === 'message_start') {
        const u = j.message?.usage || {};
        usage.inputTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        usage.outputTokens = u.output_tokens || 0;
      } else if (type === 'content_block_delta') {
        if (j.delta?.type === 'text_delta') return j.delta.text || '';
      } else if (type === 'message_delta') {
        if (j.delta?.stop_reason === 'refusal') throw declined((j.delta.stop_details || j.stop_details)?.explanation);
        if (typeof j.usage?.output_tokens === 'number') usage.outputTokens = j.usage.output_tokens;
        if (typeof j.usage?.input_tokens === 'number') usage.inputTokens = j.usage.input_tokens + (j.usage.cache_read_input_tokens || 0) + (j.usage.cache_creation_input_tokens || 0);
      } else if (type === 'message_stop') r.done = true;
      return '';
    };
  } else if (vendor === 'gemini') {
    let text = false;
    r.take = ({ data }) => {
      const j = parse(data);
      if (!j) return '';
      if (j.error) throw new BrainError(`${host} stream failed: ${j.error.message || JSON.stringify(j.error)}`, { retryable: RETRYABLE(j.error.code || 0) });
      if (j.usageMetadata) { usage.inputTokens = j.usageMetadata.promptTokenCount || 0; usage.outputTokens = j.usageMetadata.candidatesTokenCount || 0; }
      const t = (j.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
      if (t) text = true;
      if (!text && j.promptFeedback?.blockReason) throw new BrainError(`Gemini blocked this screen (${j.promptFeedback.blockReason}).`);
      return t;
    };
  } else {
    r.take = ({ data }) => {
      if (data.trim() === '[DONE]') { r.done = true; return ''; }
      const j = parse(data);
      if (!j) return '';
      if (j.error) throw new BrainError(`${host} stream failed: ${j.error.message || JSON.stringify(j.error)}`);
      if (j.usage) {
        usage.inputTokens = j.usage.prompt_tokens || 0;
        usage.outputTokens = j.usage.completion_tokens || 0;
        if (typeof j.usage.cost === 'number') usage.costUsd = j.usage.cost;
      }
      const c = j.choices?.[0]?.delta?.content;
      return Array.isArray(c) ? c.map((p) => p.text || '').join('') : c || '';
    };
  }
  return r;
}

/**
 * One streamed request: POST, then read SSE until the end, calling onText for each piece of text.
 * Busy (429/5xx, or an overloaded error event) is tried again, but only while no text has been
 * handed out yet; after that a failure is final (the caller may already have acted on the text).
 */
async function streamOnce(fetchFn, b, req, { signal, onText, started }) {
  const host = new URL(req.url).host;
  let body = req.body;
  let droppedOptions = false;
  for (let attempt = 0; ; attempt++) {
    let text = '';
    let firstTokenMs = null;
    try {
      const res = await send(fetchFn, req.url, req.headers, body, signal);
      if (!res.ok) {
        const e = httpError(req.url, res, await res.text().catch(() => ''));
        // An OpenAI-compatible server that does not know stream_options: ask once more without it.
        if (res.status === 400 && body.stream_options && !droppedOptions && /stream_options/i.test(e.message)) {
          const { stream_options: _, ...rest } = body;
          body = rest; droppedOptions = true; attempt--; continue;
        }
        throw e;
      }
      if (!res.body) throw new BrainError(`${host} sent no stream.`);
      const reader = streamReader(b.vendor, host);
      const sse = sseEvents();
      const stream = res.body.getReader();
      const cancel = () => { stream.cancel().catch(() => {}); };
      signal?.addEventListener?.('abort', cancel, { once: true });
      const take = (events) => {
        for (const ev of events) {
          const t = reader.take(ev);
          if (t) {
            if (firstTokenMs === null) firstTokenMs = Date.now() - started;
            text += t;
            try { onText?.(t); } catch { /* a listener must not break the stream */ }
          }
        }
      };
      try {
        for (;;) {
          if (signal?.aborted) throw abortError();
          let chunk;
          try { chunk = await stream.read(); } catch (e) { if (signal?.aborted) throw abortError(); throw new BrainError(`${host} stream broke: ${e.message}`); }
          if (signal?.aborted) throw abortError();
          if (chunk.done) break;
          take(sse.feed(chunk.value));
          if (reader.done) { cancel(); break; }
        }
        if (!reader.done) take(sse.end());
      } finally {
        signal?.removeEventListener?.('abort', cancel);
      }
      return { text, usage: reader.usage, firstTokenMs };
    } catch (e) {
      if (attempt < 2 && !text && e instanceof BrainError && e.retryable) { await pause(1500 * (attempt + 1), signal); continue; }
      throw e;
    }
  }
}

/** A brain that cannot stream: ask, then hand the whole answer over at once. */
const wholeAnswer = (ask) => async function askStream(opts = {}) {
  const started = Date.now();
  const r = await ask(opts);
  const firstTokenMs = r.text ? Date.now() - started : null;
  if (r.text) { try { opts.onText?.(r.text); } catch { /* a listener must not break the answer */ } }
  return { ...r, firstTokenMs };
};

/**
 * A brain: { spec, label, tier, ask(…) → { text, usage }, askStream(…) → { text, usage, firstTokenMs } }.
 *   ask({ system, text, png, dir, signal })
 *   askStream({ system, text, png, dir, signal, onText })   onText(delta) as the answer arrives;
 *          firstTokenMs is the time to the first text (null when there was none)
 *   dir    a folder the frame can be written to (CLI brains read it from there)
 *   deps   { fetch, runAgent, env } to swap in tests; delayMs: a pause between the fake's lines
 */
export function makeBrain(spec, { env = process.env, fetch: fetchFn = globalThis.fetch, runAgent, delayMs = 0 } = {}) {
  const b = typeof spec === 'string' ? parseBrain(spec) : spec;
  if (!b) throw new Error('No screen model given.');
  const base = { spec: b, label: brainLabel(b), tier: imageTier(b) };

  if (b.vendor === 'fake') {
    const replies = b.model ? JSON.parse(readFileSync(b.model, 'utf8')) : ['done "fake"'];
    let i = 0;
    const seen = [];
    const next = (text) => { seen.push(text); return replies[Math.min(i++, replies.length - 1)]; };
    return {
      ...base,
      seen,
      async ask({ text }) { return { text: next(text), usage: { inputTokens: 10, outputTokens: 5 } }; },
      // Line by line (each with its newline), so a test sees the first command before the rest.
      async askStream({ text, signal, onText } = {}) {
        const started = Date.now();
        const reply = next(text);
        let firstTokenMs = null;
        for (const piece of reply.match(/[^\n]*\n|[^\n]+$/g) || []) {
          if (signal?.aborted) throw abortError();
          if (delayMs && firstTokenMs !== null) await pause(delayMs, signal);
          if (firstTokenMs === null) firstTokenMs = Date.now() - started;
          try { onText?.(piece); } catch { /* a listener must not break the answer */ }
        }
        return { text: reply, usage: { inputTokens: 10, outputTokens: 5 }, firstTokenMs };
      },
    };
  }

  if (b.vendor === 'claude' || b.vendor === 'codex') {
    const cli = {
      ...base,
      async ask({ system, text, png, dir, signal }) {
        if (!dir) throw new Error('A CLI model needs a folder for the screenshot.');
        const run = runAgent || (await import('../runners.js')).runAgent;
        const file = join(dir, 'screen.png');
        writeFileSync(file, png);
        const prompt = b.vendor === 'claude'
          ? `${system}\n\nFirst read the screenshot: the image file screen.png in your current directory (use your Read tool). Do nothing else: do not run commands, do not edit files. Then answer.\n\n${text}`
          : `${system}\n\nThe attached image is the screenshot. Do not run commands or edit files: only answer.\n\n${text}`;
        const r = await run(b.vendor, prompt, { cwd: dir, mode: 'read', model: b.model || undefined, asTool: true, images: b.vendor === 'codex' ? [file] : undefined, timeoutMs: 5 * 60_000, signal });
        if (!r.ok) throw new BrainError(`${b.vendor} could not answer: ${r.error || 'failed'}`);
        return { text: r.output, usage: r.usage };
      },
    };
    cli.askStream = wholeAnswer(cli.ask);
    return cli;
  }

  return {
    ...base,
    async askStream({ system, text, png, signal, onText } = {}) {
      const started = Date.now();
      const req = buildRequest(b, { system, text, png, env, stream: true });
      return streamOnce(fetchFn, b, req, { signal, onText, started });
    },
    async ask({ system, text, png, signal }) {
      const req = buildRequest(b, { system, text, png, env });
      for (let attempt = 0; ; attempt++) {
        try {
          return readResponse(b.vendor, await postJson(fetchFn, req.url, req.headers, req.body, signal));
        } catch (e) {
          // Busy or overloaded: try twice more, a little later.
          if (attempt < 2 && e instanceof BrainError && /answered (429|5\d\d)/.test(e.message)) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
          throw e;
        }
      }
    },
  };
}
