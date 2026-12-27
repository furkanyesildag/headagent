// A conversation, written down: .headagent/conversations/<id>.md
//
// The run record (.headagent/bus/state.json) and the lead's CLI session live on one machine. This
// file is the part of a conversation that travels: the goal, the brief, every turn, the lead's
// recap (what was decided and why, what is open) and its last review. It is plain markdown in the
// repository, so it is committed with the team's change, a teammate or your other computer gets it
// with `git pull`, and `headagent continue --run <id>` picks the conversation up from it. The recap
// section may be edited by hand: the lead reads it as it is in the file.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readText, truncate, writeText } from './util/fs.js';

const dir = (root) => join(root, '.headagent', 'conversations');
export const conversationPath = (root, id) => join(dir(root), `${id}.md`);
export const conversationRel = (id) => `.headagent/conversations/${id}.md`;

const day = (iso) => String(iso || '').slice(0, 10);
const oneLine = (s, n) => truncate(String(s || '').replace(/\s+/g, ' ').trim(), n);

/** Write (or rewrite) the conversation file for a team run record. */
export function writeConversation(root, rec) {
  const turns = [{ n: 0, text: rec.goal, at: rec.started, from: rec.from }, ...(rec.followUps || [])];
  const statusAfter = (i) => (i + 1 < turns.length ? turns[i + 1].after : rec.status) || '';
  const meta = {
    id: rec.id,
    started: rec.started || null,
    from: rec.from || 'human',
    status: rec.status || null,
    team: rec.team || null,
    followUps: (rec.followUps || []).map((f) => ({ n: f.n, text: truncate(f.text, 2000), from: f.from, at: f.at, after: f.after })),
  };
  const lead = rec.team ? `${rec.team.name} (${rec.team.agent}${rec.team.model ? ` · ${rec.team.model}` : ''})` : '';
  const members = (rec.team?.members || []).map((m) => `${m.name} (${m.agent}${m.model ? ` · ${m.model}` : ''})`).join(', ');
  const md = [
    `# ${oneLine(String(rec.goal).split('\n')[0], 120)}`,
    '',
    `<!-- headagent conversation. Continue it on any machine: headagent continue --run ${rec.id} "<what next>"`,
    `${JSON.stringify(meta)} -->`,
    '',
    `- Conversation: \`${rec.id}\``,
    `- Status: ${rec.status || 'unknown'}${rec.ended ? ` · last turn ${day(rec.ended)}` : ''}`,
    ...(lead ? [`- Team: lead ${lead}${members ? `; ${members}` : ''}`] : []),
    '',
    '## Goal',
    '',
    String(rec.goal || '').trim(),
    '',
    ...(rec.brief ? ['## Brief', '', rec.brief.trim(), ''] : []),
    '## Turns',
    '',
    ...turns.map((t, i) => `${i + 1}. ${i ? oneLine(t.text, 300) : 'The goal.'} _(${day(t.at)}${t.from ? `, ${t.from}` : ''}${statusAfter(i) ? ` → ${statusAfter(i)}` : ''})_`),
    '',
    '## Recap',
    '',
    '<!-- Written by the lead at the end of each turn, for whoever continues: you can edit it. -->',
    '',
    (rec.recap || '_No recap yet._').trim(),
    '',
    ...(rec.teamNotes?.length ? ['## Team memory', '', '<!-- What members decided, for whoever works next: you can edit it. -->', '', ...rec.teamNotes.map((n) => `- ${n.by}${n.task ? ` (${n.task})` : ''}: ${oneLine(n.text, 400)}`), ''] : []),
    '## Last review',
    '',
    truncate(String(rec.review || '_None yet._').trim(), 3000),
    '',
  ].join('\n');
  writeText(conversationPath(root, rec.id), md);
  return conversationRel(rec.id);
}

/** Read a conversation file back: { id, goal, brief, recap, review, meta } or null. */
export function readConversation(root, id) {
  const text = readText(conversationPath(root, id));
  if (text == null) return null;
  return parseConversation(text, id);
}

export function parseConversation(text, id = null) {
  let meta = {};
  const m = text.match(/<!-- headagent conversation[^\n]*\n(\{[\s\S]*?\}) -->/);
  if (m) { try { meta = JSON.parse(m[1]); } catch { /* the sections still work */ } }
  const section = (name) => {
    const s = text.match(new RegExp(`^## ${name}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
    return s ? s[1].replace(/<!--[\s\S]*?-->/g, '').trim() : '';
  };
  const recap = section('Recap');
  const review = section('Last review');
  const teamNotes = section('Team memory').split('\n').map((l) => l.match(/^- ([^:(]+?)(?: \(([^)]+)\))?: (.+)$/)).filter(Boolean).map(([, by, task, text]) => ({ by, ...(task ? { task } : {}), text }));
  return {
    id: meta.id || id,
    goal: section('Goal'),
    brief: section('Brief') || null,
    recap: /^_No recap yet\._$/.test(recap) ? '' : recap,
    review: /^_None yet\._$/.test(review) ? '' : review,
    teamNotes,
    meta,
  };
}

/** The recap as it is in the file now (a human may have edited it), or ''. */
export function conversationRecap(root, id) {
  try { return readConversation(root, id)?.recap || ''; } catch { return ''; }
}

/** Ids of the conversations written in this repository, newest first. */
export function conversationIds(root) {
  try {
    return readdirSync(dir(root)).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort().reverse();
  } catch { return []; }
}
