#!/usr/bin/env node
// A stand-in for a coding-agent CLI, used by the orchestration tests.
// Usage: fake-agent.js <name> [--model=<m>] <prompt>   (prints JSON like `claude -p --output-format json`)
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const name = argv[0];
const model = (argv.find((a) => a.startsWith('--model=')) || '').slice(8) || '-';
// --resume=<session>: continue a session (steering). Every run first streams its session id, like
// `claude -p --output-format stream-json` does with its init line.
const resumed = (argv.find((a) => a.startsWith('--resume=')) || '').slice(9);
const prompt = argv.filter((a, i) => i > 0 && !a.startsWith('--model=') && !a.startsWith('--resume=')).at(-1) || '';
const session = resumed || `fake-${name}-${process.pid}`;
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: session }) + '\n');
const state = process.env.FAKE_STATE;
const read = (f, d) => (state && existsSync(join(state, f)) ? readFileSync(join(state, f), 'utf8') : d);
const reviews = Number(read('reviews', '0'));
const role = (prompt.match(/Your role: ([^.]+)\./) || [])[1] || '-';
const started = Date.now();
if (state) appendFileSync(join(state, 'calls.log'), `${name}|${process.env.HEADAGENT_AGENT}|${process.env.HEADAGENT_DEPTH}|${role}|${model}\n`);
if (state) appendFileSync(join(state, 'prompts.log'), `${JSON.stringify({ who: process.env.HEADAGENT_AGENT, session, prompt })}\n`);
if (state) appendFileSync(join(state, 'cwd.log'), `${process.env.HEADAGENT_AGENT}|${process.cwd()}|${process.env.HEADAGENT_ROOT}\n`);
// "FAKE_WRITE path content" in the prompt: write that file in the current directory (like an agent editing).
for (const [, f, c] of prompt.matchAll(/FAKE_WRITE (\S+) (\S+)/g)) writeFileSync(join(process.cwd(), f), `${c}\n`);

function out(result, extra = {}) {
  // "FAKE_SLOW <ms>" in the prompt: take that long (not when restarted after steering, whose prompt repeats it).
  const slow = !prompt.includes('<steering>') && prompt.match(/FAKE_SLOW (\d+)/);
  const sleep = slow ? Number(slow[1]) : Number(process.env.FAKE_SLEEP || 0);
  if (state) appendFileSync(join(state, 'sessions.log'), `${process.env.HEADAGENT_AGENT}|${session}|${resumed ? 'resume' : 'new'}\n`);
  setTimeout(() => {
    if (state) appendFileSync(join(state, 'spans.log'), `${process.env.HEADAGENT_AGENT}|${started}|${Date.now()}\n`);
    process.stdout.write(JSON.stringify({ type: 'result', result, is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20 }, ...extra }) + '\n');
  }, sleep);
}

if (prompt.includes('PLEASE_FAIL')) { process.stderr.write('boom\n'); process.exit(3); }
// A session that no longer exists (expired, another machine): the CLI refuses to resume it.
if (resumed.startsWith('gone-')) { process.stderr.write(`No conversation found with session ID: ${resumed}\n`); process.exit(1); }
// A session the model will not go on with: it answers, but only to ask for a new one.
if (resumed.startsWith('dead-')) { process.stdout.write(`${JSON.stringify({ type: 'result', result: 'API Error: cannot help with this. Start a new session to continue.', is_error: true, usage: { input_tokens: 9, output_tokens: 9 } })}\n`); process.exit(1); }
if (state && prompt.includes('<conversation-so-far>')) appendFileSync(join(state, 'saw-digest.log'), `${process.env.HEADAGENT_AGENT}|${(prompt.match(/Follow-up 1 from [^:]+: ([^\n]+)/) || [])[1] || '-'}\n`);
if (state && /Your recap of the conversation/.test(prompt)) appendFileSync(join(state, 'saw-recap.log'), `${process.env.HEADAGENT_AGENT}|${(prompt.match(/Your recap of the conversation[^\n]*\n([^\n]+)/) || [])[1]}\n`);
if (state && prompt.includes('<project-memory>')) appendFileSync(join(state, 'saw-memory.log'), `${process.env.HEADAGENT_AGENT}|${(prompt.match(/<project-memory>\n[^\n]*\n([\s\S]*?)\n<\/project-memory>/) || [])[1]?.split('\n').join(' ; ')}\n`);
if (state && prompt.includes('<changed-since-last-turn>')) appendFileSync(join(state, 'saw-since.log'), `${(prompt.match(/<changed-since-last-turn>\n([^\n]+)/) || [])[1]}\n`);
if (state && prompt.includes('<messages-while-you-waited>')) appendFileSync(join(state, 'saw-waited.log'), `${process.env.HEADAGENT_AGENT}|${[...prompt.split('<messages-while-you-waited>')[1].split('</messages-while-you-waited>')[0].matchAll(/^- [^:]+: (.+)$/gm)].map((m) => m[1]).join(' ; ')}\n`);
if (prompt.includes('PLEASE_HANG')) setTimeout(() => {}, 60_000);
else if (prompt.includes('reached your step limit')) {
  // Continued after its step limit: finishes, unless the test wants it stuck for good.
  out(read('stuck', '') ? 'Maximum steps reached. Still not done: the tests are left.' : `continued ${resumed}: finished the rest`);
} else if (prompt.includes('FAKE_STEP_LIMIT')) {
  out('Maximum steps reached — I can no longer use tools.\nDone: read the files. Left: the edit and the tests.');
} else if (prompt.includes('<chat>')) {
  const said = (prompt.match(/<chat>\n([\s\S]*?)\n<\/chat>/) || [])[1] || '';
  // A lead deciding (see converse): "FAKE_TEAM" in the message is work, so it hands it to the team.
  if (prompt.includes('between <team> and </team>') && said.includes('FAKE_TEAM')) out(`${name} will have the team do it.\n\n<team>\nDo this: ${said}\n</team>`);
  else out(`${name} replies to: ${said}${resumed ? ` (in ${resumed})` : ' (fresh)'}`);
} else if (resumed && /while you were working/.test(prompt)) {
  // Steered: report what reached it, so tests can see the message was applied to the same session.
  const msgs = [...prompt.matchAll(/Message from (\S+) while you were working: (.+)/g)].map((m) => `${m[1]}: ${m[2]}`);
  out(`resumed ${resumed} with: ${msgs.join(' | ')}`);
} else if (prompt.includes('<steering>')) {
  const section = prompt.split('Messages that arrived while you were working:')[1].split('What you had reported')[0];
  const msgs = [...section.matchAll(/^- (\S+): (.+)$/gm)].map((m) => `${m[1]}: ${m[2]}`);
  out(`restarted with steering: ${msgs.join(' | ')}`);
} else if (prompt.includes('Look at the result with fresh eyes')) {
  // Critic of a one-maker run: what the test wants it to say, or that all is fine.
  if (read('critic', '') === 'fail') { process.stderr.write('boom\n'); process.exit(3); }
  out(read('critic', 'VERDICT: APPROVE\nSEEN: the result'));
} else if (prompt.includes('INDEPENDENT AUDITOR')) {
  // Auditor: rejects once if audit-changes exists, then approves.
  const audits = Number(read('audits', '0'));
  if (state) writeFileSync(join(state, 'audits'), String(audits + 1));
  out(audits === 0 && read('audit-changes', '') ? 'VERDICT: CHANGES\n1. The empty string case is not handled.\n2. README example is wrong.' : 'VERDICT: APPROVE\nThe lead\'s review holds up.');
} else if (prompt.includes('make sure you understand exactly what the human wants')) {
  // Lead, interviewing the human: one round of questions, then the brief with the answers in it.
  const answered = [...prompt.matchAll(/Answer: (.+)/g)].map((m) => m[1]);
  // "FAKE_TWO_ROUNDS" in the goal: a second round (one question) once the first is answered.
  if (answered.length === 2 && prompt.includes('FAKE_TWO_ROUNDS')) out('One more.\n```json\n{"questions":[{"id":"q3","title":"Max length","question":"Cap the length?","options":["no cap","80"],"recommended":"no cap"}]}\n```');
  else if (!answered.length) out('Two things to settle.\n```json\n{"questions":[{"id":"q1","title":"Empty input","question":"What should slugify return for an empty string?","options":["empty string","throw"],"recommended":"empty string"},{"id":"q2","title":"Accents","question":"Strip accents?","recommended":"yes"}]}\n```');
  else out(`\`\`\`json\n${JSON.stringify({ done: true, brief: `## Brief\nDecisions: ${answered.join(' | ')}\n- [ ] tests pass` })}\n\`\`\``);
} else if (prompt.includes('split the goal into tasks for your team')) {
  if (state && prompt.includes('<brief>')) appendFileSync(join(state, 'saw-brief.log'), 'plan\n');
  if (state && prompt.includes('<follow-up>')) appendFileSync(join(state, 'saw-followup.log'), `${(prompt.match(/<follow-up>\n([^\n]+)/) || [])[1]}\n`);
  // Team lead, planning.
  out(`Here is my plan.\n\n\`\`\`json\n${read('plan.json', '{"tasks":[]}')}\n\`\`\``);
} else if (/Round \d+ of your team's work is finished/.test(prompt)) {
  // Team lead, reviewing: first review asks for one follow-up (if configured), then approves.
  if (state) writeFileSync(join(state, 'reviews'), String(reviews + 1));
  const follow = read('followup.json', '');
  // The notes for later (see splitReview): a recap of the conversation, and facts to remember.
  const notes = `\n\n<recap>\n- Decided: ${read('recap', 'keep it small')}\n- Open: nothing\n</recap>\n<remember>\n${read('remember', 'none')}\n</remember>`;
  out(reviews === 0 && follow ? `VERDICT: CHANGES\nOne thing left.${notes}\n\n\`\`\`json\n${follow}\n\`\`\`` : `VERDICT: APPROVE\nAll good.${notes}`);
} else {
  let result = `${name} did it (depth ${process.env.HEADAGENT_DEPTH})`;
  if (/Your role: reviewer/.test(prompt)) {
    // First review asks for changes, the second approves.
    if (state) writeFileSync(join(state, 'reviews'), String(reviews + 1));
    result = reviews === 0 ? 'VERDICT: CHANGES\n1. Handle the empty case.' : 'VERDICT: APPROVE\nLooks good.';
  }
  if (/Relay log so far/.test(prompt)) result += ' [saw relay log]';
  if (/Results from the tasks yours depends on/.test(prompt)) result += ' [saw deps]';
  out(result);
}
