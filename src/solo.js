// One maker: a single agent does the whole job in one session, from the human's own words, the way
// it would in its own CLI. When it is done, a critic that took no part in it looks at the result
// once, and the maker gets what it found. Nothing is split and nobody rewrites the request; a team
// (team.js) is for work that really is independent. This file has the prompts and the judgement;
// team.js runs them, so the dashboard, the conversation, gates and shipping are the same.

import { RUNNERS, SHELL_HINT, installedAgents } from './runners.js';
import { truncate } from './util/fs.js';

/** The critic's default: a cheaper model than the maker's, since it looks at the result, not at all the code. */
export function defaultCritic(manifest, maker) {
  const custom = manifest.agents?.claude?.command;
  if (maker.agent === 'claude' && !custom) return { agent: 'claude', model: 'sonnet' };
  const claude = !custom && installedAgents(manifest).some((a) => a.id === 'claude' && a.installed);
  return claude ? { agent: 'claude', model: 'sonnet' } : { agent: maker.agent, model: maker.model };
}

/** The first turn: the human's words come first and unchanged; the note after them is all headagent adds. */
export function makerPrompt({ request, memory = '', skills = '' }) {
  return [
    request.trim(),
    '',
    '<headagent-note>',
    'You do this whole job yourself, from start to finish, in this session. Nobody is at the keyboard while you work: decide open questions yourself and say what you chose.',
    'Aim for the best work of its kind, not the first version that runs. If the result has a screen, build it, run it, take screenshots and look at them yourself before you call it done, and fix what looks weak.',
    'Your last message goes to the person who asked: what you did, how you checked it, and what is still open. Do not commit or push unless they asked for it.',
    ...(memory ? ['', `Facts learned about this repository in earlier work:\n${memory}`] : []),
    ...(skills ? ['', `Skills you can use. Read the ones that fit in full before you start:\n${skills}`] : []),
    '</headagent-note>',
  ].join('\n');
}

/** Below this, a change does not need a second look (and costs exactly what the maker cost). */
const SMALL = { files: 2, lines: 30 };
export const isSmall = (c) => Boolean(c) && c.files <= SMALL.files && c.lines <= SMALL.lines;

/** How big a change is, from its patch. Changed images and other binaries always count as big. */
export function changeSize(d) {
  const files = d.files.filter((f) => !f.startsWith('.headagent/'));
  let lines = 0; let mine = false;
  for (const l of d.patch.split('\n')) {
    if (l.startsWith('diff --git ')) mine = !l.includes(' a/.headagent/');
    else if (!mine) continue;
    else if (l.startsWith('GIT binary patch')) lines += 1000;
    else if (/^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l)) lines++;
  }
  return { files: files.length, lines };
}

export function criticPrompt({ goal, report, critic }) {
  return [
    `You are ${critic.name}. Someone else did the work below; you took no part in it. Look at the result with fresh eyes, as the person who asked for it will.`,
    '',
    `<request>\n${goal.trim()}\n</request>`,
    '',
    `<what-the-maker-says>\n${truncate(report || '(nothing)', 3000)}\n</what-the-maker-says>`,
    '',
    'Look at the thing itself first. If it has a screen: build and run it, go through every screen the request touches as a new user would (first run, empty, filled, light and dark), take screenshots and open every image to see it. If it has none: run it, and try what the request asks for. Read code only to explain what you saw: do not read the whole codebase or run long test suites, the maker did that.',
    'Do NOT change files in the repository; put screenshots in a temporary folder. The `.headagent/` folder is headagent\'s own: leave it out.',
    SHELL_HINT,
    'Judge what the person would notice: what is missing from the request, what is broken, what looks basic, unfinished, inconsistent or confusing. Be concrete and honest; do not invent problems, and do not list matters of taste or things nobody would notice.',
    'The FIRST line of your reply must be exactly `VERDICT: APPROVE` (nothing worth another pass) or `VERDICT: CHANGES`.',
    'The second line must say what you saw with your own eyes: `SEEN: <screens or behaviour>`, or `SEEN: nothing, because <reason>`.',
    'Then a numbered list of at most 8 problems, the most important first. For each: where it is, what is wrong, and what good would look like there.',
  ].join('\n');
}

/** The critic's findings, back to the maker in its own session. */
export const fixPrompt = (findings) => [
  'Someone who took no part in your work looked at the result with fresh eyes, as the person who asked for it will. They found this:',
  '',
  `<findings>\n${truncate(findings, 6000)}\n</findings>`,
  '',
  'Go through every point and fix it properly, then look at the result again yourself. If a point is wrong or would make the result worse, leave it and say why. End with a message to the person who asked: the whole result as it is now, and what is still open.',
].join('\n');

/** A light model: fine for a small part or a look, not to make a whole app alone. */
export const isLight = (model) => /haiku|mini|nano|flash|lite/i.test(model || '');

/** Whether an agent can be a maker: it must be able to edit files. */
export const canMake = (agent) => agent !== 'screen' && (!RUNNERS[agent]?.modes || RUNNERS[agent].modes.includes('write'));
