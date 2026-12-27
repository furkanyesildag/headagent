// Before a team spends anything, the lead makes sure it understands the goal. It studies the
// repository (read-only), finds the facts itself, and asks the human only for decisions, in
// rounds: each round holds the open decisions that don't depend on another open one, each with
// the lead's recommended answer. When nothing that matters is left open, it writes a brief
// (decisions + acceptance criteria) that the plan, the members, the review and the audit work from.
// The round-by-round "design tree" interview is inspired by Matt Pocock's `grilling` skill
// (github.com/mattpocock/skills, MIT).

import { describeNode, extractJson } from './team.js';
import { getRunner, runAgent, SHELL_HINT } from './runners.js';
import { truncate } from './util/fs.js';

export const MAX_QUESTIONS = 5;

function qaText(history) {
  return history.map((r, i) => `Round ${i + 1}:\n${r.map((q) => `- ${q.title}: ${q.question}\n  Answer: ${q.answer}${q.answer === q.recommended ? ' (your recommendation)' : ''}`).join('\n')}`).join('\n\n');
}

export function grillPrompt({ goal, lead, manifest, history = [], round = 1, maxRounds = 3, revised = false }) {
  const last = round >= maxRounds;
  const roster = lead.members.map((m) => `- ${m.name}: ${describeNode(m, manifest)}${m.role ? ` — ${m.role}` : ''}`).join('\n');
  return [
    `You are ${lead.name}, the LEAD of a team of AI coding agents coordinated by headagent. Before you plan or assign anything, make sure you understand exactly what the human wants.`,
    '',
    `<goal>\n${goal.trim()}\n</goal>`,
    '',
    `Your team:\n${roster}`,
    '',
    'Study the repository yourself first (read-only: do not modify files). Facts that the code, docs, config or git history can answer are your job: never ask the human for them.',
    SHELL_HINT,
    'Decisions are the human\'s: choices where reasonable people could differ and the answer changes what gets built — scope, behaviour in edge cases, interfaces and names, compatibility, dependencies, how it is tested, what "done" means.',
    'When the goal is something people will see or use, the first round is about the idea, before any technical question. Bring your own: think as the best product designer you know would, and offer two or three genuinely different concepts as the options of one question (each in a sentence or two: the central idea, how it feels, the one detail people would remember), with the one you believe in as your recommendation. Think bigger than the request where that makes it better, and ask about the bold additions too, so the human chooses them with you. Skip this for a fix, a refactor or anything with no such choice.',
    'Treat the open decisions as a tree: some only make sense once others are settled. In each round ask only decisions whose prerequisites are already settled, never two questions where the answer to one could change the other.',
    `Ask at most ${MAX_QUESTIONS} questions in a round, the most consequential first. For each, give your recommended answer, and word the question so that accepting your recommendation is the natural "yes". Skip anything that does not change the outcome.`,
    history.length ? `\n<answers-so-far>\n${qaText(history)}\n</answers-so-far>` : '',
    revised ? 'The human went back and changed earlier answers: these are the answers now. Forget any question you asked that was built on the old ones.' : '',
    '',
    last
      ? `This is round ${round}, the last one: do not ask anything more. Write the brief now, choosing your recommendation for anything still open and saying so.`
      : `This is round ${round} of at most ${maxRounds}. If the goal is already clear enough to build without guessing, finish now with the brief instead of asking.`,
    '',
    'Reply with exactly one JSON block, either questions:',
    '```json\n{"questions":[{"id":"q1","title":"short title","question":"the question, with the options when there are some","options":["option A","option B"],"recommended":"your recommended answer"}]}\n```',
    'or the finished brief:',
    '```json\n{"done":true,"brief":"Markdown: the goal restated precisely; for something people see or use, the idea: the concept, its feel, look and voice, and the details that make it special, concrete enough that every member makes the same thing; the decisions (with the human\'s answers); acceptance criteria as a checklist the work can be verified against; what is out of scope."}\n```',
  ].filter((l) => l !== '').join('\n');
}

/** { questions } or { brief }, or null when the reply has neither. */
export function parseGrill(text) {
  const j = extractJson(text);
  if (j && (j.done || typeof j.brief === 'string') && String(j.brief || '').trim()) return { brief: String(j.brief).trim() };
  const raw = Array.isArray(j?.questions) ? j.questions : null;
  if (raw?.length) {
    const questions = raw.slice(0, MAX_QUESTIONS).map((q, i) => ({
      id: String(q.id || `q${i + 1}`),
      title: truncate(String(q.title || q.question || `Question ${i + 1}`).trim(), 80),
      question: String(q.question || q.title || '').trim(),
      options: Array.isArray(q.options) ? q.options.map(String).filter(Boolean).slice(0, 6) : [],
      recommended: String(q.recommended ?? q.recommendation ?? '').trim(),
    })).filter((q) => q.question);
    if (questions.length) return { questions };
  }
  return null;
}

/** How a typed reply maps to an answer: empty → recommendation, a number → that option, "?" → lead's call. */
export function interpretAnswer(q, typed) {
  const t = String(typed ?? '').trim();
  if (!t || /^(y|yes|e|evet|ok|tamam)$/i.test(t)) return q.recommended || 'your call';
  if (/^\d+$/.test(t) && q.options[Number(t) - 1]) return q.options[Number(t) - 1];
  if (t === '?' || /^(skip|pass|geç)$/i.test(t)) return 'your call (use your recommendation)';
  return t;
}

/**
 * Interview the human through the lead, then return the brief.
 * ask(questions, { round, maxRounds, answers?, canGoBack }) → Promise<answers[]> (strings, same
 * order), null to stop early, or { back: true } to go back to the round before (its questions come
 * again with their answers filled in; the lead is asked again only if an answer changed).
 */
export async function runBrief(root, { goal, lead, manifest = {}, ask, maxRounds = 3, timeoutMs, onEvent = () => {}, history: prior = [], onOutput }) {
  const history = [...prior];
  const usage = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
  let stopped = false;
  // The lead keeps one session from the first question on: it studies the repository once, and the
  // team run continues the same session (returned as `session`), so the plan starts from all of it.
  let resumable = false;
  try { resumable = Boolean(getRunner(lead.agent, manifest).resumable); } catch { /* runAgent reports it */ }
  let session = null;
  let revised = false;
  for (let round = 1; ; round++) {
    const final = stopped || round >= maxRounds;
    onEvent({ type: 'thinking', round });
    const prompt = grillPrompt({ goal, lead, manifest, history, round: final ? maxRounds : round, maxRounds, revised });
    revised = false;
    const opts = { cwd: root, mode: 'read', timeoutMs, manifest, from: 'headagent', model: lead.model, effort: lead.effort, name: lead.name, onOutput };
    let r = await runAgent(lead.agent, prompt, { ...opts, resume: resumable && session ? session : undefined });
    if (!r.ok && session) { session = null; r = await runAgent(lead.agent, prompt, opts); } // its session is gone: ask fresh
    if (r.session) session = r.session;
    if (r.usage) { usage.costUsd += r.usage.costUsd || 0; usage.inputTokens += r.usage.inputTokens || 0; usage.outputTokens += r.usage.outputTokens || 0; }
    if (!r.ok) throw new Error(`${lead.name} could not prepare the brief: ${r.error}`);
    const parsed = parseGrill(r.output);
    const done = (brief) => ({ brief, history, usage, rounds: round, session });
    if (!parsed) return done(r.output.trim());
    if (parsed.brief) return done(parsed.brief);
    if (final) return done(`${goal.trim()}\n\nOpen questions the lead still had (it decides them with its own recommendations):\n${parsed.questions.map((q) => `- ${q.title}: ${q.recommended}`).join('\n')}`);
    // The rounds answered in this interview can be gone back to. The round on top of `stack` is
    // the one asked; going back puts the round before it on top, with its answers filled in.
    const stack = [{ questions: parsed.questions, round }];
    for (;;) {
      const cur = stack[stack.length - 1];
      const answers = await ask(cur.questions, { round: cur.round, maxRounds, answers: cur.preset, canGoBack: history.length > prior.length });
      if (answers?.back) {
        if (history.length <= prior.length) continue; // nothing earlier: this round again
        const prev = history.pop();
        stack.push({ questions: prev.map(({ answer, ...q }) => q), round: cur.round - 1, preset: prev.map((q) => q.answer) });
        continue;
      }
      if (!answers) { stopped = true; history.push(cur.questions.map((q) => ({ ...q, answer: 'your call (use your recommendation)' }))); break; }
      history.push(cur.questions.map((q, i) => ({ ...q, answer: answers[i] || q.recommended || 'your call' })));
      stack.pop();
      if (!stack.length) break; // the newest round: the lead takes it from here
      // An earlier round answered again. The same answers: the round that waits comes back as it
      // was. Changed: the rounds after it were built on the old answers, so the lead asks afresh.
      if (!cur.preset.every((a, i) => a === history[history.length - 1][i].answer)) { revised = true; break; }
    }
    round = history.length - prior.length; // the loop moves on to the next round
  }
}
