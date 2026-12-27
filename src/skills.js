// Skills: folders with a SKILL.md (the open Agent Skills format) that teach an agent how to do one
// kind of job. headagent ships a small library of its own, finds the ones you already have
// (~/.claude/skills, ~/.agents/skills, ~/.codex/skills), adds more from a folder or a git repo,
// and turns them on per project:
//   .headagent/skills/<name>/   the project's copy, the source of truth (commit it)
//   .claude/skills/<name>/      where Claude Code finds it
//   .agents/skills/<name>/      where Codex, OpenCode and other Agent Skills readers find it
// The instruction files (AGENTS.md, GEMINI.md, …) list them too, so every agent knows they exist,
// and the lead of a team run can tell a member which one to follow.
// A skill can be for some agents only (.headagent/skills/.for: { name: [agent ids] }): then it is
// copied only where those agents look, and only their members are pointed at it.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from './util/frontmatter.js';
import { readText, writeText } from './util/fs.js';

export const LIBRARY_DIR = fileURLToPath(new URL('../skills/', import.meta.url));
const OUTPUTS = ['.claude/skills', '.agents/skills'];
// Claude Code reads .claude/skills; every other agent CLI reads .agents/skills.
const outputFor = (agent) => (agent === 'claude' ? '.claude/skills' : '.agents/skills');
const wantedOutputs = (agents) => (agents?.length ? OUTPUTS.filter((o) => agents.some((a) => outputFor(a) === o)) : OUTPUTS);
const SAFE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A skill folder → { name, description, dir, source } (null when it has no usable SKILL.md). */
export function readSkill(dir, source = 'folder') {
  const text = readText(join(dir, 'SKILL.md'));
  if (text == null) return null;
  const { data, body } = parseFrontmatter(text);
  const name = String(data.name || basename(dir)).trim().toLowerCase().replace(/\s+/g, '-');
  if (!SAFE.test(name)) return null;
  const description = String(data.description || body.split('\n').find((l) => l.trim() && !l.startsWith('#')) || '').trim();
  return { name, description, dir, source, files: countFiles(dir) };
}

function countFiles(dir) {
  let n = 0;
  const walk = (d) => { for (const f of readdirSync(d, { withFileTypes: true })) { if (f.name === '.git') continue; if (f.isDirectory()) walk(join(d, f.name)); else n++; } };
  try { walk(dir); } catch { /* unreadable */ }
  return n;
}

const listIn = (dir, source) => {
  let names = [];
  try { names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink()).map((d) => d.name); } catch { return []; }
  return names.sort().map((n) => readSkill(join(dir, n), source)).filter(Boolean);
};

/** headagent's own skills. */
export const librarySkills = () => listIn(LIBRARY_DIR, 'headagent');

/** Skills you already have on this machine, for every project. */
export function personalSkills(env = process.env) {
  const home = env.HEADAGENT_HOME || homedir();
  const seen = new Set();
  const out = [];
  for (const [dir, source] of [[join(home, '.claude', 'skills'), '~/.claude/skills'], [join(home, '.agents', 'skills'), '~/.agents/skills'], [join(home, '.codex', 'skills'), '~/.codex/skills']]) {
    for (const s of listIn(dir, source)) if (!seen.has(s.name)) { seen.add(s.name); out.push(s); }
  }
  return out;
}

/** The skills turned on in this project. */
export const projectSkills = (root) => listIn(join(root, '.headagent', 'skills'), 'project');

/** Everything you could turn on here: the project's own, headagent's, yours. Unique by name, in that order. */
export function allSkills(root, env = process.env) {
  const seen = new Set();
  const out = [];
  for (const s of [...projectSkills(root), ...librarySkills(), ...personalSkills(env)]) if (!seen.has(s.name)) { seen.add(s.name); out.push(s); }
  return out;
}

const same = (a, b) => readText(join(a, 'SKILL.md')) === readText(join(b, 'SKILL.md'));

// Who each skill is for: { name: [agent ids] }; a skill that is not listed is for every agent.
const forPath = (root) => join(root, '.headagent', 'skills', '.for');
export function skillTargets(root) {
  try { const m = JSON.parse(readText(forPath(root)) || '{}'); return m && typeof m === 'object' ? m : {}; } catch { return {}; }
}
/** The agents a skill is for in this project (null: every agent). */
export const skillFor = (root, name) => (skillTargets(root)[name]?.length ? skillTargets(root)[name] : null);

/** Set who a skill is for (null or [] for every agent) and put its copies where just those agents look. */
export function setSkillFor(root, name, agents) {
  if (!SAFE.test(name)) throw new Error(`No skill "${name}".`);
  const map = skillTargets(root);
  if (agents?.length) map[name] = [...new Set(agents)]; else delete map[name];
  writeText(forPath(root), `${JSON.stringify(map, null, 2)}\n`);
  const src = join(root, '.headagent', 'skills', name);
  if (existsSync(src)) placeCopies(root, name, src);
  return { name, for: map[name] || null };
}

// Copy the skill to the folders its agents read, and take it out of the others (only copies we wrote).
function placeCopies(root, name, src) {
  const want = wantedOutputs(skillFor(root, name));
  const written = [];
  const skipped = [];
  for (const out of OUTPUTS) {
    const dest = join(root, out, name);
    if (!want.includes(out)) {
      if (existsSync(dest) && isOurs(root, dest)) rmSync(dest, { recursive: true, force: true });
      continue;
    }
    if (existsSync(dest) && !same(dest, src) && !isOurs(root, dest)) { skipped.push(`${out}/${name}`); continue; }
    rmSync(dest, { recursive: true, force: true });
    cpSync(src, dest, { recursive: true });
    written.push(`${out}/${name}`);
  }
  recordSkills(root);
  return { written, skipped };
}

/** Turn a skill on in this project: copy it into .headagent/skills/ and where its agents look. */
export function enableSkill(root, skill, { agents } = {}) {
  if (!skill?.dir || !SAFE.test(skill.name)) throw new Error('Not a skill folder (it needs a SKILL.md with a name).');
  const src = join(root, '.headagent', 'skills', skill.name);
  if (resolve(skill.dir) !== resolve(src)) {
    rmSync(src, { recursive: true, force: true });
    cpSync(skill.dir, src, { recursive: true, filter: (p) => basename(p) !== '.git' });
  }
  if (agents !== undefined) {
    const map = skillTargets(root);
    if (agents?.length) map[skill.name] = [...new Set(agents)]; else delete map[skill.name];
    writeText(forPath(root), `${JSON.stringify(map, null, 2)}\n`);
  }
  return { name: skill.name, ...placeCopies(root, skill.name, src) };
}

// A copy we wrote is listed in .headagent/skills/.installed; anything else in those folders is yours.
const installedPath = (root) => join(root, '.headagent', 'skills', '.installed');
const installed = (root) => new Set((readText(installedPath(root)) || '').split('\n').filter(Boolean));
// Recorded with forward slashes; on Windows join() gives backslashes.
const isOurs = (root, dest) => installed(root).has(dest.slice(root.length + 1).replace(/\\/g, '/'));

function recordSkills(root) {
  const names = projectSkills(root).map((s) => s.name);
  const paths = names.flatMap((n) => OUTPUTS.map((o) => `${o}/${n}`)).filter((p) => existsSync(join(root, p)));
  writeText(installedPath(root), `${paths.join('\n')}\n`);
}

/** Turn a skill off: remove it from .headagent/skills/ and the copies headagent wrote (not ones you edited). */
export function disableSkill(root, name) {
  if (!SAFE.test(name)) throw new Error(`No skill "${name}".`);
  const src = join(root, '.headagent', 'skills', name);
  const removed = [];
  const kept = [];
  for (const out of OUTPUTS) {
    const dest = join(root, out, name);
    if (!existsSync(dest)) continue;
    if (isOurs(root, dest) && (!existsSync(src) || same(dest, src))) { rmSync(dest, { recursive: true, force: true }); removed.push(`${out}/${name}`); }
    else kept.push(`${out}/${name}`);
  }
  rmSync(src, { recursive: true, force: true });
  const map = skillTargets(root);
  if (map[name]) { delete map[name]; writeText(forPath(root), `${JSON.stringify(map, null, 2)}\n`); }
  recordSkills(root);
  return { name, removed, kept };
}

/** Every skill folder under dir (the folder itself, or up to three levels down). */
export function findSkills(dir, source) {
  const out = [];
  const walk = (d, depth) => {
    if (existsSync(join(d, 'SKILL.md'))) { const s = readSkill(d, source); if (s) out.push(s); return; }
    if (depth >= 3) return;
    let entries = [];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') walk(join(d, e.name), depth + 1);
  };
  walk(resolve(dir), 0);
  return out;
}

/** A folder path or a git URL → the skills in it. A git repo is cloned (shallow) to a temporary folder. */
export function skillsFrom(where) {
  const w = String(where || '').trim().replace(/^~(?=\/|$)/, homedir());
  if (!w) throw new Error('Give a folder or a git URL.');
  if (existsSync(w)) {
    if (!statSync(w).isDirectory()) throw new Error(`${where} is not a folder.`);
    return { skills: findSkills(w, w), cleanup: () => {} };
  }
  const url = /^[\w.-]+\/[\w.-]+$/.test(w) ? `https://github.com/${w}.git` : w;
  if (!/^(https:\/\/|git@|ssh:\/\/)/.test(url)) throw new Error(`No folder "${where}", and it doesn't look like a git URL (https://… or owner/repo).`);
  const tmp = mkdtempSync(join(tmpdir(), 'headagent-skills-'));
  try {
    execFileSync('git', ['clone', '--depth', '1', '--quiet', url, tmp], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`Could not clone ${url}: ${String(e.stderr || e.message).trim().split('\n').pop()}`);
  }
  return { skills: findSkills(tmp, url), cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

/** Where an agent finds a skill (the folder its CLI reads, or the other copy if that one is all there is). */
export function skillPath(name, agents, agent) {
  const outs = wantedOutputs(agents);
  const out = agent && outs.includes(outputFor(agent)) ? outputFor(agent) : outs.includes('.agents/skills') ? '.agents/skills' : outs[0];
  return `${out}/${name}/SKILL.md`;
}

// Folders a skill search in a repository never goes into: build output, dependencies, caches.
const NOT_SKILLS = new Set(['node_modules', 'build', '.build', 'DerivedData', 'Pods', 'Carthage', 'dist', 'out', 'target', 'vendor', 'coverage', '.git', '.next', '.venv', 'venv', '__pycache__']);
const KEEP_DOT = new Set(['.claude', '.agents', '.headagent']);

/** Skill folders anywhere in a repository (a checked-in folder of skills, not only .headagent/skills). */
export function repoSkills(root, maxDepth = 5) {
  const base = resolve(root);
  const out = [];
  const walk = (d, depth) => {
    if (depth && existsSync(join(d, 'SKILL.md'))) { const s = readSkill(d, d.slice(base.length + 1).replace(/\\/g, '/')); if (s) out.push(s); return; }
    if (depth >= maxDepth) return;
    let entries = [];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || NOT_SKILLS.has(e.name) || (e.name.startsWith('.') && !KEEP_DOT.has(e.name))) continue;
      walk(join(d, e.name), depth + 1);
    }
  };
  walk(base, 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Every skill a team member can use here, unique by name: the project's own (.headagent/skills),
 * the ones checked in anywhere in the repo, then yours (~/.claude/skills, ~/.agents/skills, …).
 * native: the agents whose CLI already loads it by itself (Claude Code: .claude/skills here and
 * ~/.claude/skills); every other agent is pointed at its SKILL.md.
 */
export function teamSkills(root, env = process.env) {
  const home = env.HEADAGENT_HOME || homedir();
  const map = skillTargets(root);
  const seen = new Set();
  const out = [];
  const claudeDirs = [join(resolve(root), '.claude', 'skills'), join(home, '.claude', 'skills')];
  const add = (s, where) => {
    if (seen.has(s.name)) return;
    seen.add(s.name);
    const native = claudeDirs.some((d) => resolve(s.dir).startsWith(d)) || (where === 'project' && existsSync(join(root, '.claude', 'skills', s.name, 'SKILL.md')));
    out.push({ ...s, where, for: where === 'project' && map[s.name]?.length ? map[s.name] : null, native: native ? ['claude'] : [] });
  };
  for (const s of projectSkills(root)) add(s, 'project');
  for (const s of repoSkills(root)) add(s, 'repo');
  for (const s of personalSkills(env)) add(s, 'personal');
  return out;
}

/** The plugin name repo skills are loaded under in Claude Code: they are called `repo:<name>`. */
export const SKILL_PLUGIN = 'repo';

/** The skills Claude Code would not load by itself, for a session-only plugin (see runners.js). */
export const claudePluginSkills = (root, env = process.env) => teamSkills(root, env).filter((s) => !s.native.includes('claude') && (!s.for || s.for.includes('claude'))).map((s) => ({ name: s.name, dir: s.dir }));

/**
 * The skills as a list for prompts ('' when there are none). With an agent, only the skills for it,
 * the way it opens them (Claude Code: its Skill tool; other CLIs: the SKILL.md path); without one,
 * every skill, with who it is for. Descriptions are cut short: the SKILL.md has the rest.
 */
export function skillsIndex(root, agent, env = process.env) {
  const home = env.HEADAGENT_HOME || homedir();
  const list = teamSkills(root, env).filter((s) => !agent || !s.for || s.for.includes(agent));
  if (!list.length) return '';
  const short = (d) => (d.length > 220 ? `${d.slice(0, 217).trimEnd()}…` : d);
  const pathOf = (s) => {
    if (s.where === 'project') return skillPath(s.name, s.for, agent);
    const p = resolve(s.dir, 'SKILL.md');
    const under = (base) => (p.startsWith(resolve(base) + sep) ? p.slice(resolve(base).length + 1).split(sep).join('/') : null);
    return under(root) ?? (under(home) ? `~/${under(home)}` : p);
  };
  // Claude Code lists every skill with its description itself: the names are enough.
  if (agent === 'claude') return `Your Skill tool has them all (call it with the name): ${list.map((s) => `\`${s.native.includes('claude') ? s.name : `${SKILL_PLUGIN}:${s.name}`}\``).join(', ')}.`;
  return list.map((s) => {
    const open = agent === 'claude' ? `Skill \`${s.native.includes('claude') ? s.name : `${SKILL_PLUGIN}:${s.name}`}\`` : `\`${pathOf(s)}\``;
    return `- **${s.name}**: ${short(s.description)} (${open})${s.for && !agent ? ` — for ${s.for.join(', ')} only` : ''}`;
  }).join('\n');
}

/** The SKILL.md of a skill, for a preview. */
export const skillText = (s) => readText(join(s.dir, 'SKILL.md')) || '';
