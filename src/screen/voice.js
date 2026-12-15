// Speech to text for the screen agent, and recording from the microphone, with no dependencies.
//
//   whisper[:<model file or name>]   whisper.cpp on this machine (whisper-cli), no key, nothing leaves it
//   openai[:<model>]                 OpenAI /audio/transcriptions        OPENAI_API_KEY (OPENAI_BASE_URL)
//   groq[:<model>]                   Groq, OpenAI-compatible             GROQ_API_KEY
//   openai-compatible:<model>        any server with /audio/transcriptions   HEADAGENT_STT_BASE_URL (+ HEADAGENT_STT_API_KEY)
//   gemini[:<model>]                 Gemini generateContent with the audio inline   GEMINI_API_KEY or GOOGLE_API_KEY
//   fake:<text>                      always hears <text> (tests)
//
// Recording goes through a tool the OS already has (or one small package): pw-record / arecord /
// parecord on Linux, ffmpeg or sox on macOS, ffmpeg on Windows. Everything is WAV, 16 kHz mono,
// which is what whisper.cpp wants and every API takes.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { execTool, hasBin } from './drivers.js';

export const STT_VENDORS = ['whisper', 'openai', 'groq', 'openai-compatible', 'gemini', 'fake'];
const ALIAS = { 'whisper.cpp': 'whisper', 'whisper-cpp': 'whisper', local: 'whisper', google: 'gemini' };

// Model names change often: these are the defaults as of late 2026. Override with the spec
// (openai:whisper-1) or HEADAGENT_STT_MODEL.
const DEFAULT_MODEL = {
  openai: 'gpt-4o-mini-transcribe',
  groq: 'whisper-large-v3-turbo',
  gemini: 'gemini-2.5-flash',
};

const BASE = {
  openai: (env) => env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
  groq: () => 'https://api.groq.com/openai/v1',
  'openai-compatible': (env) => env.HEADAGENT_STT_BASE_URL,
};
const KEY = {
  openai: (env) => env.OPENAI_API_KEY,
  groq: (env) => env.GROQ_API_KEY,
  'openai-compatible': (env) => env.HEADAGENT_STT_API_KEY,
};

// whisper-cli is the current name; whisper-cpp is what some packages (Homebrew, Nix) install;
// `main` is what older builds produced.
const WHISPER_BINS = ['whisper-cli', 'whisper-cpp', 'main'];

/** "openai:gpt-4o-transcribe" / "whisper:/path/ggml-base.bin" / "groq" → { vendor, model } (model null = the default). */
export function parseStt(spec) {
  const s = String(spec || '').trim();
  if (!s) return null;
  const m = s.match(/^([a-z][a-z.-]*)(?::([\s\S]+))?$/i);
  const vendor = m && (ALIAS[m[1].toLowerCase()] || m[1].toLowerCase());
  if (!vendor || !STT_VENDORS.includes(vendor)) {
    throw new Error(`Unknown speech-to-text "${s}". Use one of ${STT_VENDORS.filter((v) => v !== 'fake').join(', ')} (e.g. whisper, openai, groq:whisper-large-v3, gemini).`);
  }
  const model = m[2]?.trim() || null;
  if (vendor === 'openai-compatible' && !model) throw new Error('Say which model the server should use: openai-compatible:<model>.');
  if (vendor === 'fake' && model == null) return { vendor, model: '' };
  return { vendor, model };
}

const modelOf = (stt, env) => stt.model || (stt.vendor === 'whisper' || stt.vendor === 'fake' ? null : env.HEADAGENT_STT_MODEL || DEFAULT_MODEL[stt.vendor] || null);

export function sttLabel(stt, env = process.env) {
  if (!stt) return 'none';
  if (stt.vendor === 'fake') return 'fake';
  if (stt.vendor === 'whisper') return `whisper.cpp${stt.model ? `:${basename(stt.model)}` : ''}`;
  return `${stt.vendor}:${modelOf(stt, env)}`;
}

// ------------------------------------------------------------------ whisper.cpp models

export function whisperModelDirs(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  return [join(home, '.cache', 'whisper'), join(home, '.local', 'share', 'whisper'), '/usr/share/whisper.cpp/models'];
}

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

/**
 * The ggml model file to use: a path, a name (base.en → ggml-base.en.bin in the usual folders),
 * HEADAGENT_WHISPER_MODEL, else the first ggml-*.bin found. null when there is none.
 */
export function findWhisperModel(want, env = process.env) {
  const w = want || env.HEADAGENT_WHISPER_MODEL || null;
  const dirs = whisperModelDirs(env);
  if (w) {
    if (/[\\/]/.test(w)) return isFile(w) ? w : null;
    for (const d of dirs) for (const name of [w, `ggml-${w}.bin`, `ggml-${w}`]) if (isFile(join(d, name))) return join(d, name);
    return null;
  }
  for (const d of dirs) {
    let names = [];
    try { names = readdirSync(d); } catch { continue; }
    const hit = names.filter((n) => /^ggml-.+\.bin$/.test(n)).sort()[0];
    if (hit) return join(d, hit);
  }
  return null;
}

const whisperBin = (env, has) => env.HEADAGENT_WHISPER_BIN || WHISPER_BINS.find((b) => has(b)) || null;

/**
 * What to use when nothing is named: HEADAGENT_STT, then config.screen.stt, then whisper.cpp when it
 * and a model are installed (private and free), then whichever API key is set. null = nothing.
 */
export function defaultStt({ env = process.env, config = null, has = (b) => hasBin(b, env) } = {}) {
  const named = env.HEADAGENT_STT || config?.screen?.stt;
  if (named) return parseStt(named);
  // `main` is too generic a name to take as proof that whisper.cpp is installed.
  if ((env.HEADAGENT_WHISPER_BIN || has('whisper-cli') || has('whisper-cpp')) && findWhisperModel(null, env)) return { vendor: 'whisper', model: null };
  if (env.OPENAI_API_KEY) return { vendor: 'openai', model: null };
  if (env.GROQ_API_KEY) return { vendor: 'groq', model: null };
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) return { vendor: 'gemini', model: null };
  return null;
}

// ------------------------------------------------------------------ WAV

/** RIFF/WAVE header → format details, or null. Tolerates the unset sizes a recorder cut short leaves. */
function parseWav(buf) {
  if (!buf || buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let pos = 12;
  let fmt = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      fmt = {
        format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4),
        byteRate: buf.readUInt32LE(body + 8), bitsPerSample: buf.readUInt16LE(body + 14),
      };
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the sub-format GUID.
      if (fmt.format === 0xfffe && size >= 40 && body + 26 <= buf.length) fmt.format = buf.readUInt16LE(body + 24);
    } else if (id === 'data') {
      if (!fmt) return null;
      const avail = buf.length - body;
      const dataBytes = size === 0 || size === 0xffffffff || size > avail ? avail : size;
      return { ...fmt, dataBytes };
    }
    pos = body + size + (size % 2);
  }
  return null;
}

export function wavInfo(buf) {
  const w = parseWav(buf);
  if (!w || !w.byteRate) return null;
  return { sampleRate: w.sampleRate, channels: w.channels, bitsPerSample: w.bitsPerSample, durationMs: Math.round((w.dataBytes / w.byteRate) * 1000) };
}

const isWhisperReady = (w) => !!w && w.format === 1 && w.sampleRate === 16000 && w.channels === 1 && w.bitsPerSample === 16;

const EXT = { wav: 'wav', 'x-wav': 'wav', wave: 'wav', webm: 'webm', ogg: 'ogg', mpeg: 'mp3', mp3: 'mp3', mp4: 'm4a', m4a: 'm4a', 'x-m4a': 'm4a', flac: 'flac', aac: 'aac' };
const cleanMime = (mime) => String(mime || 'audio/wav').split(';')[0].trim().toLowerCase();
const extOf = (mime) => EXT[cleanMime(mime).split('/')[1]] || 'bin';

// ------------------------------------------------------------------ transcribe

class SttError extends Error {}

async function readJson(res, host) {
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = j?.error?.message || j?.error || j?.message || text.slice(0, 300);
    throw new SttError(`${host} answered ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
  }
  if (!j) throw new SttError(`${host} did not answer with JSON.`);
  return j;
}

async function post(fetchFn, url, init, signal) {
  const host = new URL(url).host;
  for (let attempt = 0; ; attempt++) {
    let res;
    try { res = await fetchFn(url, { method: 'POST', ...init, signal }); } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new SttError(`Could not reach ${host}: ${e.message}`);
    }
    try { return await readJson(res, host); } catch (e) {
      // Busy: once more, a little later.
      if (attempt < 1 && /answered (429|5\d\d)/.test(e.message)) { await new Promise((r) => setTimeout(r, 1200)); continue; }
      throw e;
    }
  }
}

/** The request for an API vendor (exported for tests): { url, init } with init.body a FormData or JSON. */
export function buildSttRequest(stt, { audio, mime = 'audio/wav', language, env = process.env }) {
  const model = modelOf(stt, env);
  if (stt.vendor === 'gemini') {
    const key = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
    if (!key) throw new SttError('gemini speech-to-text: set GEMINI_API_KEY.');
    const ask = `Transcribe this audio exactly, in the language it is spoken${language ? ` (${language})` : ''}. Reply with the text only: no quotes, no notes, no timestamps.`;
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      init: {
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: ask }, { inline_data: { mime_type: cleanMime(mime), data: Buffer.from(audio).toString('base64') } }] }],
          generationConfig: { temperature: 0 },
        }),
      },
    };
  }
  const base = BASE[stt.vendor]?.(env);
  if (!base) throw new SttError(`${stt.vendor} speech-to-text: set HEADAGENT_STT_BASE_URL to the server's /v1 URL.`);
  const key = KEY[stt.vendor]?.(env);
  if (stt.vendor !== 'openai-compatible' && !key) throw new SttError(`${stt.vendor} speech-to-text: set ${stt.vendor === 'openai' ? 'OPENAI_API_KEY' : 'GROQ_API_KEY'}.`);
  const form = new FormData();
  form.append('file', new Blob([audio], { type: cleanMime(mime) }), `audio.${extOf(mime)}`);
  form.append('model', model);
  if (language) form.append('language', language);
  form.append('response_format', 'json');
  // No content-type header: fetch writes the multipart boundary itself.
  return { url: `${base.replace(/\/$/, '')}/audio/transcriptions`, init: { headers: key ? { authorization: `Bearer ${key}` } : {}, body: form } };
}

async function whisperCpp(stt, { audio, mime, language, env, exec, has, signal }) {
  const bin = whisperBin(env, has);
  if (!bin) throw new SttError('whisper.cpp is not installed (whisper-cli). Install it (macOS: brew install whisper-cpp; else build github.com/ggml-org/whisper.cpp), or set HEADAGENT_WHISPER_BIN.');
  const model = findWhisperModel(stt.model, env);
  if (!model) {
    const want = stt.model || env.HEADAGENT_WHISPER_MODEL;
    throw new SttError(want
      ? `whisper.cpp model "${want}" not found (looked in ${whisperModelDirs(env).join(', ')}).`
      : `No whisper.cpp model found. Download one (e.g. ggml-base.bin from huggingface.co/ggerganov/whisper.cpp) into ~/.cache/whisper, or set HEADAGENT_WHISPER_MODEL.`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'headagent-stt-'));
  try {
    const wav = parseWav(audio);
    let input = join(dir, 'audio.wav');
    if (isWhisperReady(wav)) writeFileSync(input, audio);
    else {
      // whisper.cpp reads 16 kHz mono WAV only.
      if (!has('ffmpeg')) throw new SttError('whisper.cpp needs 16 kHz mono WAV and this audio is not: install ffmpeg to convert it (apt install ffmpeg · brew install ffmpeg · winget install ffmpeg).');
      const raw = join(dir, `input.${wav ? 'wav' : extOf(mime)}`);
      writeFileSync(raw, audio);
      const r = await exec('ffmpeg', ['-y', '-i', raw, '-ar', '16000', '-ac', '1', input], { timeoutMs: 60_000 });
      if (r.code !== 0) throw new SttError(`ffmpeg could not convert the audio${r.stderr ? `: ${r.stderr.split('\n').slice(-2).join(' ')}` : ''}`);
    }
    if (signal?.aborted) throw Object.assign(new Error('Stopped.'), { name: 'AbortError' });
    // whisper.cpp assumes English unless told; auto lets a multilingual model hear any language.
    const lang = language || (/\.en(\.bin)?$|\.en[-.]/.test(basename(model)) ? null : 'auto');
    const r = await exec(bin, ['-nt', '-np', '-f', input, '-m', model, ...(lang ? ['-l', lang] : [])], { timeoutMs: 5 * 60_000 });
    if (r.code !== 0) throw new SttError(`${bin} failed${r.stderr ? `: ${r.stderr.split('\n').slice(-3).join(' ')}` : ` (exit code ${r.code})`}`);
    return { text: cleanWhisper(r.stdout), model };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// whisper prints one line a segment and marks silence as [BLANK_AUDIO].
const cleanWhisper = (out) => String(out).replace(/\[BLANK_AUDIO\]/g, ' ').split('\n').map((l) => l.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();

/**
 * Audio → text. `stt` is a spec string, a parsed { vendor, model }, or nothing (defaultStt()).
 *   deps   fetch, exec (execTool-shaped), has (bin on PATH?) to swap in tests
 * @returns {{ text, ms, stt: string }}
 */
export async function transcribe(audio, { mime = 'audio/wav', stt, env = process.env, config = null, fetch: fetchFn = globalThis.fetch, exec = execTool, has = (b) => hasBin(b, env), language, signal } = {}) {
  const s = typeof stt === 'string' ? parseStt(stt) : stt || defaultStt({ env, config, has });
  if (!s) throw new SttError('No speech-to-text is set up. Install whisper.cpp with a model, set OPENAI_API_KEY, GROQ_API_KEY or GEMINI_API_KEY, or name one with HEADAGENT_STT (e.g. whisper, openai, groq, gemini).');
  if (!audio?.length) throw new SttError('No audio to transcribe (it is empty).');
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  if (s.vendor === 'fake') return { text: s.model, ms: ms(), stt: sttLabel(s, env) };
  if (s.vendor === 'whisper') {
    const r = await whisperCpp(s, { audio, mime, language, env, exec, has, signal });
    return { text: r.text, ms: ms(), stt: sttLabel({ vendor: 'whisper', model: r.model }, env) };
  }
  const req = buildSttRequest(s, { audio, mime, language, env });
  const j = await post(fetchFn, req.url, req.init, signal);
  const text = s.vendor === 'gemini'
    ? (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('')
    : j.text ?? '';
  if (s.vendor === 'gemini' && !text && j.promptFeedback?.blockReason) throw new SttError(`Gemini blocked this audio (${j.promptFeedback.blockReason}).`);
  return { text: String(text).trim(), ms: ms(), stt: sttLabel(s, env) };
}

// ------------------------------------------------------------------ recording

const INSTALL_RECORDER = {
  linux: 'install PipeWire tools (pw-record: apt install pipewire-bin), alsa-utils (arecord) or pulseaudio-utils (parecord)',
  darwin: 'brew install ffmpeg (or brew install sox), and allow Microphone for your terminal in System Settings → Privacy & Security',
  win32: 'winget install ffmpeg (then set HEADAGENT_MIC_DEVICE if it cannot find your microphone)',
};

/**
 * The command that records `seconds` of 16 kHz mono WAV into `file` (pure, for tests). null = no
 * recorder on this machine. `timed` says whether the tool stops by itself; `quit` is what to write
 * to its stdin to make it stop cleanly (ffmpeg's q, which works on Windows too, unlike SIGINT).
 */
export function recordPlan({ platform = process.platform, has = (b) => hasBin(b, process.env, platform), seconds = 8, file, device = null } = {}) {
  const s = String(Math.max(0.5, Number(seconds) || 8));
  if (platform === 'linux') {
    if (has('pw-record')) return { cmd: 'pw-record', args: ['--rate', '16000', '--channels', '1', '--format', 's16', ...(device ? ['--target', device] : []), file], timed: false };
    if (has('arecord')) return { cmd: 'arecord', args: ['-q', ...(device ? ['-D', device] : []), '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'wav', '-d', String(Math.max(1, Math.ceil(Number(s)))), file], timed: true };
    if (has('parecord')) return { cmd: 'parecord', args: ['--rate=16000', '--channels=1', '--format=s16le', '--file-format=wav', ...(device ? [`--device=${device}`] : []), file], timed: false };
    return null;
  }
  if (platform === 'darwin') {
    // avfoundation ":0" = no video, audio device 0 (the default microphone, usually).
    if (has('ffmpeg')) return { cmd: 'ffmpeg', args: ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'avfoundation', '-i', `:${device || '0'}`, '-t', s, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', file], timed: true, quit: 'q' };
    for (const bin of ['sox', 'rec']) {
      if (has(bin)) return { cmd: bin, args: [...(bin === 'sox' ? ['-q', '-d'] : ['-q']), '-r', '16000', '-c', '1', '-b', '16', file, 'trim', '0', s], timed: true };
    }
    return null;
  }
  if (platform === 'win32') {
    // DirectShow has no "default" device: it needs a name (HEADAGENT_MIC_DEVICE, else recordAudio asks ffmpeg for the first one).
    if (has('ffmpeg')) return { cmd: 'ffmpeg', args: ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'dshow', '-i', `audio=${device || ''}`, '-t', s, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', file], timed: true, quit: 'q', ...(device ? {} : { needsDevice: true }) };
    return null;
  }
  return null;
}

/** Audio device names out of `ffmpeg -list_devices true -f dshow -i dummy` (its stderr). */
export function parseDshowDevices(text) {
  const out = [];
  let inAudio = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (/Alternative name/.test(line)) continue;
    // ffmpeg 5+: '[dshow @ …] "Microphone (Realtek)" (audio)'
    const tagged = line.match(/"([^"]+)"\s+\((audio|video|none)\)/);
    if (tagged) { if (tagged[2] === 'audio') out.push(tagged[1]); continue; }
    // older: a "DirectShow audio devices" header, then '"name"' lines
    if (/DirectShow audio devices/i.test(line)) { inAudio = true; continue; }
    if (/DirectShow video devices/i.test(line)) { inAudio = false; continue; }
    const plain = inAudio && line.match(/"([^"]+)"/);
    if (plain) out.push(plain[1]);
  }
  return out;
}

/** Run a recorder until it stops by itself, `ms` passes, or `signal` fires; stop it cleanly so the WAV is finished. */
export function spawnRecorder(cmd, args, { stopAfterMs, signal, quit } = {}) {
  return new Promise((resolve, reject) => {
    let err = '';
    let child;
    try { child = spawn(cmd, args, { stdio: [quit ? 'pipe' : 'ignore', 'ignore', 'pipe'], windowsHide: true }); } catch (e) { reject(e); return; }
    let killer = null;
    const stop = () => {
      if (child.exitCode != null || killer) return;
      try { if (quit) child.stdin.write(quit); else child.kill('SIGINT'); } catch { /* already gone */ }
      killer = setTimeout(() => child.kill('SIGKILL'), 3000);
    };
    const timer = setTimeout(stop, stopAfterMs);
    const onAbort = () => stop();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) stop();
    const done = () => { clearTimeout(timer); clearTimeout(killer); signal?.removeEventListener('abort', onAbort); };
    child.stdin?.on('error', () => { /* it quit first */ });
    child.stderr.on('data', (d) => { err += d; if (err.length > 20_000) err = err.slice(-10_000); });
    child.on('error', (e) => { done(); reject(e.code === 'ENOENT' ? new Error(`\`${cmd}\` is not installed or not on PATH.`) : e); });
    child.on('close', (code) => { done(); resolve({ code, stderr: err.trim() }); });
  });
}

/**
 * Record from the default microphone: `seconds` at most, or until `signal` fires (push-to-talk
 * released: what was said so far is kept). Returns the WAV bytes; also kept in `file` when given.
 *   deps   exec (spawnRecorder-shaped), probe (execTool-shaped, for the Windows device list), has
 */
export async function recordAudio({ seconds = 8, platform = process.platform, env = process.env, has = (b) => hasBin(b, env, platform), exec = spawnRecorder, probe = execTool, signal, file, device = env.HEADAGENT_MIC_DEVICE || null } = {}) {
  let dev = device;
  if (platform === 'win32' && !dev && has('ffmpeg')) {
    const r = await probe('ffmpeg', ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { timeoutMs: 15_000 }).catch(() => null);
    dev = parseDshowDevices(`${r?.stderr || ''}\n${r?.stdout || ''}`)[0] || null;
    if (!dev) throw new Error('No microphone found through ffmpeg (DirectShow). Name it with HEADAGENT_MIC_DEVICE (see: ffmpeg -list_devices true -f dshow -i dummy).');
  }
  const dir = file ? null : mkdtempSync(join(tmpdir(), 'headagent-mic-'));
  const out = file || join(dir, 'voice.wav');
  try {
    try { unlinkSync(out); } catch { /* none yet */ }
    const plan = recordPlan({ platform, has, seconds, file: out, device: dev });
    if (!plan) throw new Error(`No way to record from the microphone here: ${INSTALL_RECORDER[platform] || 'install ffmpeg'}.`);
    const ms = Math.round(Number(seconds) * 1000);
    // A tool that stops by itself gets a little slack before we stop it.
    const r = await exec(plan.cmd, plan.args, { stopAfterMs: plan.timed ? ms + 5000 : ms, signal, quit: plan.quit });
    const buf = existsSync(out) ? readFileSync(out) : Buffer.alloc(0);
    if (!wavInfo(buf)) {
      const why = r?.stderr ? `: ${r.stderr.split('\n').slice(-3).join(' ')}` : '';
      throw new Error(`${plan.cmd} recorded nothing${why}${platform === 'darwin' ? ' (allow Microphone for your terminal in System Settings → Privacy & Security)' : ''}.`);
    }
    return buf;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
