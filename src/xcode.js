// The automatic build gate for Xcode projects: when a run has no quality gates of its own and the
// folder holds an Xcode project, every writing task must leave it building. Found again after each
// task, because the first task may be the one that creates the project.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { readText } from './util/fs.js';

const SKIP = new Set(['node_modules', 'Pods', 'Carthage', 'build', 'DerivedData', 'vendor', 'dist']);
const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const onPath = (bin, env) => String(env.PATH || '').split(delimiter).some((d) => d && existsSync(join(d, bin)));
const run = (bin, args, opts) => new Promise((done) => {
  execFile(bin, args, { timeout: 120_000, maxBuffer: 10_000_000, ...opts }, (e, stdout) => done({ ok: !e, stdout: String(stdout || '') }));
});

/** The nearest entry whose name passes `is`, at most two folders down (the shallowest wins). */
function nearest(dir, is) {
  let level = [dir];
  for (let depth = 0; depth <= 2 && level.length; depth++) {
    const next = [];
    for (const d of level) {
      let entries = [];
      try { entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
      const hit = entries.find((e) => is(e.name));
      if (hit) return join(d, hit.name);
      for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name) && !/\.(xcodeproj|xcworkspace|xcassets)$/.test(e.name)) next.push(join(d, e.name));
    }
    level = next;
  }
  return null;
}

/** Where a folder's gate builds go: apart from Xcode's own, so the two never lock each other out. */
export const gateBuildDir = (dir) => join(tmpdir(), 'headagent-build', createHash('sha1').update(resolve(dir)).digest('hex').slice(0, 12));
export const removeGateBuild = (dir) => { try { rmSync(gateBuildDir(dir), { recursive: true, force: true }); } catch { /* only a cache */ } };

function platformOf(project) {
  const text = readText(join(project, 'project.pbxproj')) || '';
  for (const [sdk, name] of [['iphone', 'iOS Simulator'], ['macosx', 'macOS'], ['appletv', 'tvOS Simulator'], ['xr', 'visionOS Simulator'], ['watch', 'watchOS Simulator']]) {
    if (new RegExp(`(SDKROOT|SUPPORTED_PLATFORMS) = "?[^;]*${sdk}`).test(text)) return name;
  }
  return null;
}

const schemesIn = (container) => {
  try { return readdirSync(join(container, 'xcshareddata', 'xcschemes')).filter((f) => f.endsWith('.xcscheme')).map((f) => f.slice(0, -9)).sort(); } catch { return []; }
};

/** The command that builds the Xcode project in a folder, or null (no project, no Xcode, not a Mac). */
export async function xcodeGate(dir, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'darwin' || env.HEADAGENT_AUTO_GATES === '0' || !onPath('xcodebuild', env)) return null;
  const isProject = (n) => n.endsWith('.xcodeproj');
  let project = nearest(dir, isProject);
  if (!project) {
    // XcodeGen: the project itself is often git-ignored, so a fresh worktree does not have it.
    const spec = nearest(dir, (n) => n === 'project.yml');
    if (!spec || !/^targets:/m.test(readText(spec) || '') || !onPath('xcodegen', env)) return null;
    await run('xcodegen', ['generate', '--quiet'], { cwd: dirname(spec), env });
    project = nearest(dir, isProject);
    if (!project) return null;
  }
  const name = basename(project, '.xcodeproj');
  // A workspace beside the project (CocoaPods, several projects) is what has to be built.
  let workspace = null;
  try { workspace = readdirSync(dirname(project)).filter((f) => f.endsWith('.xcworkspace')).sort((a, b) => (b === `${name}.xcworkspace`) - (a === `${name}.xcworkspace`))[0] || null; } catch { /* none */ }
  const container = workspace ? join(dirname(project), workspace) : project;
  const flag = workspace ? '-workspace' : '-project';
  let schemes = [...new Set([...schemesIn(container), ...schemesIn(project)])];
  if (!schemes.length) {
    const r = await run('xcodebuild', [flag, container, '-list', '-json'], { cwd: dir, env });
    try { const j = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))); schemes = (j.workspace || j.project)?.schemes || []; } catch { /* no schemes */ }
  }
  const scheme = schemes.includes(name) ? name : schemes[0];
  const target = platformOf(project);
  if (!scheme || !target) return null;
  return ['xcodebuild', flag, relative(dir, container), '-scheme', scheme, '-destination', `generic/platform=${target}`, '-derivedDataPath', gateBuildDir(dir), '-quiet', 'build', 'CODE_SIGNING_ALLOWED=NO', `ARCHS=${process.arch === 'arm64' ? 'arm64' : 'x86_64'}`].map(quote).join(' ');
}

/**
 * Whether a failed automatic gate is the code's fault. xcodebuild exits 65 when the build itself
 * fails; anything else (no simulator platform, no license, no network for packages, a timeout) is
 * this machine's, and must not fail a member's work.
 */
export const isBuildFailure = (g) => g.code === 65 && !/must be enabled before it can be used|is not installed\. (?:Please )?[Dd]ownload|agree to the Xcode license/.test(g.output || '');
