// Skills for a team: found anywhere in the repo, opened by Claude Code through its Skill tool (a
// session-only plugin) and by every other CLI through the SKILL.md path. Synthetic skills only.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { skillPluginArgs } from '../src/runners.js';
import { claudePluginSkills, repoSkills, skillsIndex, teamSkills } from '../src/skills.js';
import { QUALITY } from '../src/team.js';

const skill = (dir, name, description) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}.\n`);
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ha-skills-'));
  const home = mkdtempSync(join(tmpdir(), 'ha-home-'));
  skill(join(root, 'app-skills', 'design', 'polish-ui'), 'polish-ui', 'Make every screen feel finished.');
  skill(join(root, 'app-skills', 'growth', 'first-run'), 'first-run', 'Design a first run people finish.');
  skill(join(root, '.claude', 'skills', 'native-one'), 'native-one', 'Claude Code finds this one itself.');
  skill(join(root, 'node_modules', 'pkg', 'dep-skill'), 'dep-skill', 'From a dependency: never listed.');
  skill(join(root, 'build', 'copied'), 'copied', 'Build output: never listed.');
  skill(join(home, '.claude', 'skills', 'mine'), 'mine', 'A personal Claude Code skill.');
  skill(join(home, '.agents', 'skills', 'shared'), 'shared', 'A personal Agent Skills skill.');
  return { root, home, env: { HEADAGENT_HOME: home } };
}

test('skills checked in anywhere in the repo are found, but not in dependencies or build output', () => {
  const { root, env } = fixture();
  assert.deepEqual(repoSkills(root).map((s) => s.name), ['first-run', 'native-one', 'polish-ui']);
  const all = teamSkills(root, env);
  assert.deepEqual(all.map((s) => `${s.name}:${s.where}:${s.native.join('')}`), ['first-run:repo:', 'native-one:repo:claude', 'polish-ui:repo:', 'mine:personal:claude', 'shared:personal:']);
  // Claude Code gets the ones it would not load by itself; .claude/skills and ~/.claude/skills it already has.
  assert.deepEqual(claudePluginSkills(root, env).map((s) => s.name), ['first-run', 'polish-ui', 'shared']);
});

test('each agent is told how it opens a skill: Claude Code by name in its Skill tool, the others by path', () => {
  const { root, env } = fixture();
  const claude = skillsIndex(root, 'claude', env);
  assert.match(claude, /Skill tool/);
  assert.match(claude, /`repo:polish-ui`/);
  assert.match(claude, /`native-one`/);
  assert.doesNotMatch(claude, /dep-skill|copied/);
  const codex = skillsIndex(root, 'codex', env);
  assert.match(codex, /\*\*polish-ui\*\*: Make every screen feel finished\. \(`app-skills\/design\/polish-ui\/SKILL\.md`\)/);
  assert.match(codex, /\*\*shared\*\*.*`~\/\.agents\/skills\/shared\/SKILL\.md`/);
  // The lead sees every skill with what it is for, to name them in the tasks.
  assert.match(skillsIndex(root, undefined, env), /\*\*first-run\*\*: Design a first run people finish\./);
});

test('the Claude Code plugin links the skills and is removed without touching them', () => {
  const { root } = fixture();
  const tmp = mkdtempSync(join(tmpdir(), 'ha-run-'));
  const src = join(root, 'app-skills', 'design', 'polish-ui');
  const args = skillPluginArgs({ tmp }, [{ name: 'polish-ui', dir: src }, { name: '../evil', dir: src }]);
  assert.equal(args[0], '--plugin-dir');
  assert.equal(JSON.parse(readFileSync(join(args[1], '.claude-plugin', 'plugin.json'), 'utf8')).name, 'repo');
  assert.ok(lstatSync(join(args[1], 'skills', 'polish-ui')).isSymbolicLink() || existsSync(join(args[1], 'skills', 'polish-ui', 'SKILL.md')));
  assert.ok(!existsSync(join(args[1], 'evil')) && !existsSync(join(tmp, 'evil')));
  rmSync(tmp, { recursive: true, force: true });
  assert.ok(existsSync(join(src, 'SKILL.md')), 'the skill itself is still there');
});

test('every prompt carries the world-class bar', () => {
  assert.match(QUALITY.plan, /world-class/);
  assert.match(QUALITY.plan, /onboarding/);
  assert.match(QUALITY.plan, /Do NOT add features/, 'depth, not a longer list');
  assert.match(QUALITY.plan, /proof in proportion/);
  assert.match(QUALITY.member, /never report a shortcut as done/);
  assert.match(QUALITY.review, /the verdict is CHANGES/);
});
