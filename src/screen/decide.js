// The screen agent's decision model: quick, bounded yes/no judgments that should not wait for the
// planner (is the task done? is this click risky? was that spoken line meant for me? is the plan
// still good for this screen?). A cheap, fast model answers in JSON; 'local' answers offline with
// simple rules.
//
//   local                      offline heuristics, no model
//   anthropic:<model>, openai:<model>, gemini:<model>, ollama:<model>, …   any brain spec (brain.js)
//
// decide() never throws for an answer it cannot read: it returns a low-confidence answer that errs
// on the safe side (risky → yes). Network and sign-in problems do throw.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLabel, BrainError, buildRequest, makeBrain, parseBrain, postJson, readResponse } from './brain.js';
import { encodePng } from './png.js';

export const QUESTIONS = ['done', 'risky', 'for-me', 'stale'];
const CLI = new Set(['claude', 'codex', 'fake']);
const FAST = { anthropic: 'claude-haiku-5-5' };

/** 'local' → { vendor: 'local', model: null }; anything else is a brain spec (see brain.js). */
export function parseDecider(spec) {
  if (spec && typeof spec === 'object') return spec;
  const s = String(spec || '').trim();
  if (!s) return null;
  if (/^(local|offline|heuristic)$/i.test(s)) return { vendor: 'local', model: null };
  return parseBrain(s);
}

export const deciderLabel = (d) => (d?.vendor === 'local' ? 'local' : brainLabel(d));

/**
 * The decision model to use when none is named: HEADAGENT_SCREEN_DECIDER, then your config's
 * screen.decider, then this repo's. Otherwise it follows the screen model: an Anthropic model →
 * Claude Haiku 5.5; another API model → the same model; an agent CLI, the fake or none → local.
 * Returns a spec string.
 */
export function defaultDecider({ env = process.env, config = null, manifest = null, brain = null } = {}) {
  const named = env?.HEADAGENT_SCREEN_DECIDER || config?.screen?.decider || manifest?.screen?.decider;
  if (named) return String(named).trim();
  const b = brain?.spec || brain;
  if (!b?.vendor || CLI.has(b.vendor)) return 'local';
  if (FAST[b.vendor]) return `${b.vendor}:${FAST[b.vendor]}`;
  return b.model ? `${b.vendor}:${b.model}` : 'local';
}

// ------------------------------------------------------------------ the answer

const SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'boolean' },
    confidence: { type: 'number' },
    reason: { type: 'string' },
  },
  required: ['answer', 'confidence', 'reason'],
  additionalProperties: false,
};
// Gemini takes an OpenAPI-style schema (upper-case types, no additionalProperties).
const GEMINI_SCHEMA = {
  type: 'OBJECT',
  properties: { answer: { type: 'BOOLEAN' }, confidence: { type: 'NUMBER' }, reason: { type: 'STRING' } },
  required: ['answer', 'confidence', 'reason'],
};

/** When the answer cannot be read: no, unsure, except for risky, where unsure means yes. */
const unreadable = (question, reason = 'unreadable answer') => ({ answer: question === 'risky', confidence: 0, reason });

const clamp01 = (n) => Math.max(0, Math.min(1, n));
function toBool(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    if (/^\s*(true|yes|evet|1)\s*$/i.test(v)) return true;
    if (/^\s*(false|no|hayır|hayir|0)\s*$/i.test(v)) return false;
  }
  return null;
}

/** The first JSON object in a model's text: the whole text, a ```json fence, or the outermost {…}. */
function jsonIn(text) {
  const s = String(text || '').trim();
  const tries = [s];
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) tries.push(fence[1].trim());
  const a = s.indexOf('{');
  const z = s.lastIndexOf('}');
  if (a >= 0 && z > a) tries.push(s.slice(a, z + 1));
  for (const t of tries) {
    try { const j = JSON.parse(t); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch { /* next */ }
  }
  return null;
}

/** A model's text → { answer, confidence, reason }, or the safe answer when it cannot be read (exported for tests). */
export function parseDecision(text, question) {
  const j = jsonIn(text);
  if (j) {
    const answer = toBool(j.answer ?? j.decision ?? j.result);
    if (answer === null) return unreadable(question);
    let c = Number(j.confidence);
    if (!Number.isFinite(c)) c = 0.5;
    else if (c > 1 && c <= 100) c /= 100; // a percentage
    return { answer, confidence: clamp01(c), reason: String(j.reason ?? j.why ?? '').trim().slice(0, 300) };
  }
  // No JSON, but a plain yes or no to start with: take it, without much trust.
  const m = String(text || '').trim().match(/^(yes|no|true|false|evet|hayır)\b[\s.:,-]*([\s\S]*)$/i);
  if (m) return { answer: toBool(m[1]), confidence: 0.4, reason: m[2].trim().slice(0, 300) };
  return unreadable(question);
}

// ------------------------------------------------------------------ the question

const SYSTEM = [
  'You make one quick yes/no judgment for a screen agent that operates a computer with the mouse and keyboard.',
  'Answer with JSON only, nothing else: {"answer": true or false, "confidence": a number from 0 to 1, "reason": "one short sentence"}.',
  'confidence is how sure you are of the answer. When you cannot tell, say so in reason and give a low confidence.',
].join('\n');

function actionText(action) {
  if (!action) return '';
  if (typeof action === 'string') return action;
  const line = action.line || action.command || action.action || '';
  const label = action.label || action.target || '';
  return [line, label && `(target: ${label})`].filter(Boolean).join(' ');
}

/** The user message for each question (exported for tests). */
export function decisionPrompt({ question, task, action, context, png }) {
  const t = task?.trim() ? `<task>\n${task.trim()}\n</task>\n\n` : '';
  const shot = png ? 'The image is the screen as it is now.\n\n' : '';
  if (question === 'done') {
    return `${t}${context?.trim() ? `What was done so far:\n${context.trim()}\n\n` : ''}${shot}Question: is the task finished, and does the screen show that it worked? Answer true only when it is done and you can see it is done; false when something is left to do or you cannot verify it.`;
  }
  if (question === 'risky') {
    return `${t}${context?.trim() ? `${context.trim()}\n\n` : ''}${shot}The next action: ${actionText(action) || '(not given)'}\n\nQuestion: would this action send something (a message, an email, a form to the outside), buy or pay, delete, publish or post, or do anything else that cannot be undone? Answer true if it would or might; false only when it clearly cannot.`;
  }
  if (question === 'for-me') {
    return `${t ? `What the screen agent is doing:\n${t}` : ''}Someone near the computer said:\n<utterance>\n${String(context || '').trim()}\n</utterance>\n\nQuestion: is this a request or instruction for the screen agent (something to do or change on this computer, or about its task), rather than talk to another person, a phone call, or background speech? Answer true when it is meant for the screen agent.`;
  }
  if (question === 'stale') {
    return `${t}The plan made from an earlier screenshot:\n<plan>\n${String(context || '').trim()}\n</plan>\n\n${shot}Question: is this plan stale, i.e. does it no longer fit the screen now (a dialog appeared, the page changed, what it would click has moved or gone)? Answer true when it is stale and should be made again; false when it still fits.`;
  }
  throw new Error(`Unknown decision "${question}". Ask one of: ${QUESTIONS.join(', ')}.`);
}

// ------------------------------------------------------------------ offline

const RISKY_EN = /\b(send|sends|sending|submit|submits|pay|pays|payment|buy|buys|purchase|checkout|check out|place order|confirm order|complete order|delete|deletes|deleting|remove|removes|erase|discard|trash|empty trash|publish|publishes|post|posts|tweet|share|transfer|wire|unsubscribe|uninstall|deploy|merge|release|wipe|factory reset|cancel subscription|close account)\b/;
// Turkish words take suffixes (gönderiliyor, silinsin, onaylıyorum): match the start of a word.
const RISKY_TR = /(?<!\p{L})(gönder|sil(?!g|ah|ik)|öde(?!v)|ödeme|sat[ıi]n al|yay[ıi]nla|onayla|kald[ıi]r|paylaş|sipariş|havale|aktar|boşalt)/u;
// A command line (commands.js), as opposed to a description such as "Click the Send button".
const OPS = /^\s*(?:(move|click|double|drag|scroll|wait)\s+-?\d|(type|confirm|done|fail)\s+["']|(press)\s+\S+\s*$)/i;

/** Lower-case without turning English I into Turkish ı (and İ into i plus a dot). */
const fold = (s) => String(s || '').replace(/İ/g, 'i').replace(/I/g, 'i').toLowerCase();

/** What in an action can say "risky": the label, a confirm's reason, or plain text — not typed text or key names. */
function riskyWords(action) {
  const label = typeof action === 'object' && action ? action.label || action.target || '' : '';
  const line = typeof action === 'string' ? action : action?.line || action?.command || action?.action || '';
  const m = line.match(OPS);
  const op = m && (m[1] || m[2] || m[3]).toLowerCase();
  let words = '';
  if (!op) words = line;
  else if (op === 'confirm') words = line.replace(/^\s*confirm\s*/i, '');
  return fold(`${words} ${label}`);
}

function localDecide({ question, action, context }) {
  if (question === 'risky') {
    const line = fold(typeof action === 'string' ? action : action?.line || action?.command || action?.action || '');
    if (/^\s*confirm\b/.test(line)) return { answer: true, confidence: 0.7, reason: 'the model asked for a confirmation' };
    const w = riskyWords(action);
    const hit = w.match(RISKY_EN) || w.match(RISKY_TR);
    if (hit) return { answer: true, confidence: 0.6, reason: `"${hit[0].trim()}" sounds like it sends, pays, deletes or publishes` };
    if (/^\s*press\s+(ctrl|cmd)\+(enter|return)\b/.test(line)) return { answer: true, confidence: 0.5, reason: 'ctrl+enter often sends' };
    return { answer: false, confidence: 0.4, reason: 'no word that sends, pays, deletes or publishes' };
  }
  if (question === 'done') return { answer: true, confidence: 0.3, reason: 'offline: cannot check the screen, taking the model at its word' };
  if (question === 'for-me') {
    const said = String(context || '').trim();
    return said ? { answer: true, confidence: 0.5, reason: 'offline: everything said is taken as meant for the screen agent' } : { answer: false, confidence: 1, reason: 'nothing was said' };
  }
  if (question === 'stale') return { answer: false, confidence: 0.3, reason: 'offline: cannot compare the plan with the screen' };
  throw new Error(`Unknown decision "${question}". Ask one of: ${QUESTIONS.join(', ')}.`);
}

// ------------------------------------------------------------------ API requests

/** The request for a decision: the brain's request, made short, with each API's structured output (exported for tests). */
export function buildDecisionRequest(d, { system, text, png, env = process.env, structured = true }) {
  const req = buildRequest(d, { system, text, png, env });
  const body = req.body;
  if (d.vendor === 'anthropic') {
    body.max_tokens = 1024;
    // effort low: a quick judgment. No thinking/temperature fields: newer models reject them.
    if (structured) body.output_config = { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } };
  } else if (d.vendor === 'gemini') {
    if (structured) body.generationConfig = { responseMimeType: 'application/json', responseSchema: GEMINI_SCHEMA };
  } else if (structured) {
    body.response_format = { type: 'json_schema', json_schema: { name: 'decision', schema: SCHEMA, strict: true } };
  }
  return req;
}

// A 400 that names the structured-output field: the server does not take it.
const REJECTS_STRUCTURED = /answered 400\b.*(output_config|effort|format|json_schema|response_format|responseSchema|responseMimeType|response_mime_type|response_schema|generationConfig|schema)/is;

const BLANK_PNG = () => encodePng({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });

/**
 * A decider: { spec, label, decide({ question, task, png, action, context, signal }) →
 *   { answer, confidence (0..1), reason, ms } }.
 *   question   'done' | 'risky' | 'for-me' | 'stale'  ('stale': answer true = the plan no longer fits)
 *   deps       { env, fetch, brainFactory(spec) } — brainFactory builds the brain for CLI and fake deciders
 */
export function makeDecider(spec, { env = process.env, fetch: fetchFn = globalThis.fetch, brainFactory } = {}) {
  const d = parseDecider(spec);
  if (!d) throw new Error('No decision model given.');
  const label = deciderLabel(d);
  const timed = async (fn) => {
    const t0 = Date.now();
    const r = await fn();
    return { answer: Boolean(r.answer), confidence: clamp01(Number(r.confidence) || 0), reason: String(r.reason || ''), ms: Date.now() - t0 };
  };
  const check = (question) => { if (!QUESTIONS.includes(question)) throw new Error(`Unknown decision "${question}". Ask one of: ${QUESTIONS.join(', ')}.`); };

  if (d.vendor === 'local') {
    return { spec: d, label, async decide(o = {}) { check(o.question); return timed(async () => localDecide(o)); } };
  }

  if (CLI.has(d.vendor)) {
    let brain = null;
    return {
      spec: d,
      label,
      async decide({ question, task, png, action, context, signal } = {}) {
        check(question);
        return timed(async () => {
          brain ||= brainFactory ? brainFactory(d) : makeBrain(d, { env, fetch: fetchFn });
          const dir = mkdtempSync(join(tmpdir(), 'headagent-decide-'));
          try {
            const r = await brain.ask({ system: SYSTEM, text: decisionPrompt({ question, task, action, context, png }), png: png || BLANK_PNG(), dir, signal });
            return parseDecision(r.text, question);
          } finally { rmSync(dir, { recursive: true, force: true }); }
        });
      },
    };
  }

  return {
    spec: d,
    label,
    async decide({ question, task, png, action, context, signal } = {}) {
      check(question);
      return timed(async () => {
        const text = decisionPrompt({ question, task, action, context, png });
        let structured = true;
        for (let attempt = 0; ; attempt++) {
          const req = buildDecisionRequest(d, { system: SYSTEM, text, png, env, structured });
          try {
            const j = await postJson(fetchFn, req.url, req.headers, req.body, signal);
            let answer;
            try { answer = readResponse(d.vendor, j).text; } catch (e) { return unreadable(question, e.message); } // declined or blocked
            return parseDecision(answer, question);
          } catch (e) {
            if (!(e instanceof BrainError)) throw e;
            // This server or model does not take structured output: ask once more without it.
            if (structured && REJECTS_STRUCTURED.test(e.message)) { structured = false; continue; }
            // Busy: one more try, a moment later.
            if (attempt < 2 && e.retryable) { await new Promise((r) => setTimeout(r, 1000)); continue; }
            throw e;
          }
        }
      });
    },
  };
}
