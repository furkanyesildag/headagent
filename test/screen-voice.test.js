import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildSttRequest, defaultStt, findWhisperModel, parseDshowDevices, parseStt, recordAudio, recordPlan, transcribe, wavInfo } from '../src/screen/voice.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'headagent-voice-test-'));
const none = () => false;
const only = (...bins) => (b) => bins.includes(b);

/** A synthetic PCM WAV: `ms` of silence. */
function makeWav({ sampleRate = 16000, channels = 1, bits = 16, ms = 500 } = {}) {
  const blockAlign = channels * (bits / 8);
  const dataBytes = Math.round((sampleRate * ms) / 1000) * blockAlign;
  const b = Buffer.alloc(44 + dataBytes);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + dataBytes, 4); b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * blockAlign, 28); b.writeUInt16LE(blockAlign, 32); b.writeUInt16LE(bits, 34);
  b.write('data', 36, 'latin1'); b.writeUInt32LE(dataBytes, 40);
  return b;
}

function fakeFetch(reply, status = 200) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init }); return { ok: status < 400, status, text: async () => JSON.stringify(reply) }; };
  fn.calls = calls;
  return fn;
}

// ------------------------------------------------------------------ specs

test('voice: parseStt reads every vendor, aliases and models', () => {
  assert.deepEqual(parseStt('whisper'), { vendor: 'whisper', model: null });
  assert.deepEqual(parseStt('whisper:/models/ggml-small.bin'), { vendor: 'whisper', model: '/models/ggml-small.bin' });
  assert.deepEqual(parseStt('whisper.cpp:base.en'), { vendor: 'whisper', model: 'base.en' });
  assert.deepEqual(parseStt('openai'), { vendor: 'openai', model: null });
  assert.deepEqual(parseStt('openai:whisper-1'), { vendor: 'openai', model: 'whisper-1' });
  assert.deepEqual(parseStt('groq:whisper-large-v3'), { vendor: 'groq', model: 'whisper-large-v3' });
  assert.deepEqual(parseStt('google'), { vendor: 'gemini', model: null });
  assert.deepEqual(parseStt('openai-compatible:faster-whisper'), { vendor: 'openai-compatible', model: 'faster-whisper' });
  assert.deepEqual(parseStt('fake:open the settings: then wait'), { vendor: 'fake', model: 'open the settings: then wait' });
  assert.equal(parseStt(''), null);
  assert.throws(() => parseStt('openai-compatible'), /openai-compatible:<model>/);
  assert.throws(() => parseStt('siri'), /Unknown speech-to-text/);
});

test('voice: defaultStt prefers the named one, then whisper.cpp with a model, then keys', () => {
  const home = tmp();
  assert.deepEqual(defaultStt({ env: { HEADAGENT_STT: 'groq', OPENAI_API_KEY: 'k' }, has: none }), { vendor: 'groq', model: null });
  assert.deepEqual(defaultStt({ env: {}, config: { screen: { stt: 'gemini:gemini-x' } }, has: none }), { vendor: 'gemini', model: 'gemini-x' });
  // whisper-cli installed but no model anywhere: skip to the keys
  assert.deepEqual(defaultStt({ env: { HOME: home, OPENAI_API_KEY: 'k' }, has: only('whisper-cli') }), { vendor: 'openai', model: null });
  mkdirSync(join(home, '.cache', 'whisper'), { recursive: true });
  writeFileSync(join(home, '.cache', 'whisper', 'ggml-base.bin'), 'x');
  assert.deepEqual(defaultStt({ env: { HOME: home, OPENAI_API_KEY: 'k' }, has: only('whisper-cli') }), { vendor: 'whisper', model: null });
  assert.equal(findWhisperModel(null, { HOME: home }), join(home, '.cache', 'whisper', 'ggml-base.bin'));
  assert.equal(findWhisperModel('base', { HOME: home }), join(home, '.cache', 'whisper', 'ggml-base.bin'));
  assert.equal(findWhisperModel('large', { HOME: home }), null);
  // `main` alone is not proof of whisper.cpp
  assert.deepEqual(defaultStt({ env: { HOME: home, GROQ_API_KEY: 'g' }, has: only('main') }), { vendor: 'groq', model: null });
  assert.deepEqual(defaultStt({ env: { HOME: home, GOOGLE_API_KEY: 'g' }, has: none }), { vendor: 'gemini', model: null });
  assert.equal(defaultStt({ env: { HOME: home }, has: none }), null);
});

// ------------------------------------------------------------------ APIs

test('voice: OpenAI, Groq and OpenAI-compatible send multipart with file, model and language', async () => {
  const audio = makeWav();
  const f = fakeFetch({ text: ' open the browser ' });
  const r = await transcribe(audio, { stt: 'openai', env: { OPENAI_API_KEY: 'sk-test' }, fetch: f, language: 'en' });
  assert.equal(r.text, 'open the browser');
  assert.equal(r.stt, 'openai:gpt-4o-mini-transcribe');
  assert.equal(typeof r.ms, 'number');
  const { url, init } = f.calls[0];
  assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, 'Bearer sk-test');
  assert.equal(init.headers['content-type'], undefined, 'fetch sets the multipart boundary');
  assert.ok(init.body instanceof FormData);
  assert.equal(init.body.get('model'), 'gpt-4o-mini-transcribe');
  assert.equal(init.body.get('language'), 'en');
  const file = init.body.get('file');
  assert.equal(file.type, 'audio/wav');
  assert.equal(file.name, 'audio.wav');
  assert.equal(file.size, audio.length);

  const g = fakeFetch({ text: 'hi' });
  await transcribe(audio, { stt: 'groq', mime: 'audio/webm;codecs=opus', env: { GROQ_API_KEY: 'gk', HEADAGENT_STT_MODEL: 'distil-whisper' }, fetch: g });
  assert.equal(g.calls[0].url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(g.calls[0].init.body.get('model'), 'distil-whisper', 'HEADAGENT_STT_MODEL overrides the default');
  assert.equal(g.calls[0].init.body.get('file').name, 'audio.webm');
  assert.equal(g.calls[0].init.body.get('language'), null);

  const c = fakeFetch({ text: 'x' });
  await transcribe(audio, { stt: 'openai-compatible:my-whisper', env: { HEADAGENT_STT_BASE_URL: 'http://127.0.0.1:9000/v1/' }, fetch: c });
  assert.equal(c.calls[0].url, 'http://127.0.0.1:9000/v1/audio/transcriptions');
  assert.equal(c.calls[0].init.headers.authorization, undefined);
  assert.equal(c.calls[0].init.body.get('model'), 'my-whisper');

  assert.throws(() => buildSttRequest({ vendor: 'openai', model: null }, { audio, env: {} }), /OPENAI_API_KEY/);
  assert.throws(() => buildSttRequest({ vendor: 'openai-compatible', model: 'm' }, { audio, env: {} }), /HEADAGENT_STT_BASE_URL/);
  await assert.rejects(transcribe(audio, { stt: 'openai', env: { OPENAI_API_KEY: 'k' }, fetch: fakeFetch({ error: { message: 'bad audio' } }, 400) }), /answered 400: bad audio/);
});

test('voice: Gemini gets the audio inline with a transcribe-only instruction', async () => {
  const audio = makeWav({ ms: 100 });
  const f = fakeFetch({ candidates: [{ content: { parts: [{ text: 'Merhaba dünya\n' }] } }] });
  const r = await transcribe(audio, { stt: 'gemini', mime: 'audio/ogg', env: { GEMINI_API_KEY: 'gk' }, fetch: f, language: 'tr' });
  assert.equal(r.text, 'Merhaba dünya');
  assert.equal(r.stt, 'gemini:gemini-2.5-flash');
  const { url, init } = f.calls[0];
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
  assert.equal(init.headers['x-goog-api-key'], 'gk');
  const body = JSON.parse(init.body);
  const parts = body.contents[0].parts;
  assert.match(parts[0].text, /Transcribe this audio exactly.*\(tr\).*text only/);
  assert.equal(parts[1].inline_data.mime_type, 'audio/ogg');
  assert.deepEqual(Buffer.from(parts[1].inline_data.data, 'base64'), audio);
});

test('voice: fake hears its text; nothing set up is a clear error', async () => {
  assert.deepEqual((await transcribe(Buffer.from('x'), { stt: 'fake:open mail' })).text, 'open mail');
  await assert.rejects(transcribe(Buffer.from('x'), { env: { HOME: tmp() }, has: none }), /No speech-to-text is set up/);
  await assert.rejects(transcribe(Buffer.alloc(0), { stt: 'fake:x' }), /empty/);
});

// ------------------------------------------------------------------ whisper.cpp

function fakeExec(whisperOut = ' hello there\n [BLANK_AUDIO]\n second line \n') {
  const calls = [];
  const fn = async (cmd, args) => {
    calls.push({ cmd, args: [...args], existed: args.filter((a) => a.includes('headagent-stt-')).map((a) => existsSync(a)) });
    if (cmd === 'ffmpeg') { writeFileSync(args[args.length - 1], makeWav()); return { code: 0, stdout: '', stderr: '' }; }
    return { code: 0, stdout: whisperOut, stderr: '' };
  };
  fn.calls = calls;
  return fn;
}

test('voice: whisper.cpp runs 16 kHz mono WAV as it is, with auto language and cleanup', async () => {
  const dir = tmp();
  const model = join(dir, 'ggml-small.bin');
  writeFileSync(model, 'x');
  const exec = fakeExec();
  const r = await transcribe(makeWav(), { stt: `whisper:${model}`, env: { HOME: dir }, exec, has: only('whisper-cli') });
  assert.equal(r.text, 'hello there second line');
  assert.equal(r.stt, 'whisper.cpp:ggml-small.bin');
  assert.equal(exec.calls.length, 1, 'no conversion needed');
  const { cmd, args, existed } = exec.calls[0];
  assert.equal(cmd, 'whisper-cli');
  assert.deepEqual(args.slice(0, 2), ['-nt', '-np']);
  assert.equal(args[args.indexOf('-m') + 1], model);
  assert.deepEqual(args.slice(-2), ['-l', 'auto']);
  const wav = args[args.indexOf('-f') + 1];
  assert.ok(existed.every(Boolean), 'the WAV existed while whisper ran');
  assert.equal(existsSync(wav), false, 'temp files are removed');
});

test('voice: whisper.cpp converts other audio with ffmpeg first, English-only models get no -l', async () => {
  const dir = tmp();
  mkdirSync(join(dir, '.local', 'share', 'whisper'), { recursive: true });
  const model = join(dir, '.local', 'share', 'whisper', 'ggml-base.en.bin');
  writeFileSync(model, 'x');
  const exec = fakeExec('  ok  ');
  const r = await transcribe(makeWav({ sampleRate: 48000, channels: 2 }), { stt: 'whisper', env: { HOME: dir }, exec, has: only('whisper-cpp', 'ffmpeg') });
  assert.equal(r.text, 'ok');
  assert.deepEqual(exec.calls.map((c) => c.cmd), ['ffmpeg', 'whisper-cpp']);
  const ff = exec.calls[0].args;
  assert.deepEqual([ff[0], ff[1], ...ff.slice(3, 7)], ['-y', '-i', '-ar', '16000', '-ac', '1']);
  assert.match(ff[2], /input\.wav$/);
  const out = ff[ff.length - 1];
  const w = exec.calls[1].args;
  assert.equal(w[w.indexOf('-f') + 1], out, 'whisper reads the converted file');
  assert.equal(w.includes('-l'), false);
  assert.equal(existsSync(ff[2]) || existsSync(out), false, 'temp files are removed');

  // webm input, language given
  const exec2 = fakeExec('hi');
  await transcribe(Buffer.from('webm bytes'), { stt: 'whisper', mime: 'audio/webm', language: 'de', env: { HOME: dir, HEADAGENT_WHISPER_MODEL: model }, exec: exec2, has: only('whisper-cli', 'ffmpeg') });
  assert.match(exec2.calls[0].args[2], /input\.webm$/);
  assert.deepEqual(exec2.calls[1].args.slice(-2), ['-l', 'de']);

  // no ffmpeg, no model, no binary: say what to install
  await assert.rejects(transcribe(Buffer.from('webm'), { stt: 'whisper', mime: 'audio/webm', env: { HOME: dir }, exec: fakeExec(), has: only('whisper-cli') }), /install ffmpeg/);
  await assert.rejects(transcribe(makeWav(), { stt: 'whisper:tiny', env: { HOME: dir }, exec: fakeExec(), has: only('whisper-cli') }), /model "tiny" not found/);
  await assert.rejects(transcribe(makeWav(), { stt: 'whisper', env: { HOME: dir }, exec: fakeExec(), has: none }), /whisper\.cpp is not installed/);
  const failing = async () => ({ code: 1, stdout: '', stderr: 'error: failed to load model' });
  await assert.rejects(transcribe(makeWav(), { stt: 'whisper', env: { HOME: dir }, exec: failing, has: only('whisper-cli') }), /whisper-cli failed: error: failed to load model/);
});

// ------------------------------------------------------------------ recording

test('voice: recordPlan picks each OS recorder', () => {
  const f = '/tmp/v.wav';
  assert.deepEqual(recordPlan({ platform: 'linux', has: only('pw-record', 'arecord'), seconds: 5, file: f }),
    { cmd: 'pw-record', args: ['--rate', '16000', '--channels', '1', '--format', 's16', f], timed: false });
  assert.deepEqual(recordPlan({ platform: 'linux', has: only('arecord', 'parecord'), seconds: 4.2, file: f }),
    { cmd: 'arecord', args: ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'wav', '-d', '5', f], timed: true });
  assert.equal(recordPlan({ platform: 'linux', has: only('parecord'), file: f }).cmd, 'parecord');
  assert.equal(recordPlan({ platform: 'linux', has: none, file: f }), null);

  const mac = recordPlan({ platform: 'darwin', has: only('ffmpeg', 'sox'), seconds: 6, file: f });
  assert.equal(mac.cmd, 'ffmpeg');
  assert.deepEqual(mac.args.slice(mac.args.indexOf('-f'), mac.args.indexOf('-f') + 6), ['-f', 'avfoundation', '-i', ':0', '-t', '6']);
  assert.equal(mac.quit, 'q');
  assert.deepEqual(recordPlan({ platform: 'darwin', has: only('sox'), seconds: 3, file: f }),
    { cmd: 'sox', args: ['-q', '-d', '-r', '16000', '-c', '1', '-b', '16', f, 'trim', '0', '3'], timed: true });
  assert.equal(recordPlan({ platform: 'darwin', has: only('rec'), file: f }).cmd, 'rec');

  const win = recordPlan({ platform: 'win32', has: only('ffmpeg'), seconds: 8, file: f, device: 'Microphone (USB)' });
  assert.ok(win.args.includes('dshow') && win.args.includes('audio=Microphone (USB)'));
  assert.equal(win.needsDevice, undefined);
  assert.equal(recordPlan({ platform: 'win32', has: only('ffmpeg'), file: f }).needsDevice, true);
  assert.equal(recordPlan({ platform: 'win32', has: none, file: f }), null);
});

test('voice: dshow device lists parse in old and new ffmpeg formats', () => {
  const v5 = '[dshow @ 0x1] "Integrated Camera" (video)\n[dshow @ 0x1]   Alternative name "@device_pnp_x"\n[dshow @ 0x1] "Microphone Array (Realtek)" (audio)\n';
  assert.deepEqual(parseDshowDevices(v5), ['Microphone Array (Realtek)']);
  const v4 = '[dshow @ 0x1] DirectShow video devices\n[dshow @ 0x1]  "Cam"\n[dshow @ 0x1] DirectShow audio devices\n[dshow @ 0x1]  "Mic 1"\n[dshow @ 0x1]     Alternative name "@device_cm_x"\n';
  assert.deepEqual(parseDshowDevices(v4), ['Mic 1']);
});

test('voice: recordAudio runs the plan and returns the WAV (fake recorder, no microphone)', async () => {
  const seen = [];
  const exec = async (cmd, args, opts) => { seen.push({ cmd, args, opts }); writeFileSync(args[args.length - 1], makeWav({ ms: 250 })); return { code: 0, stderr: '' }; };
  const buf = await recordAudio({ seconds: 2, platform: 'linux', has: only('pw-record'), exec, env: {} });
  assert.equal(wavInfo(buf).durationMs, 250);
  assert.equal(seen[0].cmd, 'pw-record');
  assert.equal(seen[0].opts.stopAfterMs, 2000, 'pw-record has no duration flag: we stop it');
  assert.equal(existsSync(seen[0].args[seen[0].args.length - 1]), false, 'temp file removed');

  // Windows: the first DirectShow microphone, found through ffmpeg
  const probe = async () => ({ code: 1, stdout: '', stderr: '[dshow @ 0] "Mic (USB)" (audio)' });
  const winSeen = [];
  const wexec = async (cmd, args, opts) => { winSeen.push({ args, opts }); writeFileSync(args[args.length - 1], makeWav()); return { code: 0, stderr: '' }; };
  const keep = join(tmp(), 'kept.wav');
  await recordAudio({ seconds: 3, platform: 'win32', has: only('ffmpeg'), exec: wexec, probe, env: {}, file: keep });
  assert.ok(winSeen[0].args.includes('audio=Mic (USB)'));
  assert.equal(winSeen[0].opts.quit, 'q');
  assert.equal(winSeen[0].opts.stopAfterMs, 8000, 'self-timed recorders get slack');
  assert.ok(existsSync(keep), 'a named file is kept');

  await assert.rejects(recordAudio({ platform: 'linux', has: none, env: {} }), /pw-record|arecord/);
  await assert.rejects(recordAudio({ platform: 'linux', has: only('arecord'), exec: async () => ({ code: 1, stderr: 'no device' }), env: {} }), /recorded nothing: no device/);
});

test('voice: wavInfo reads synthetic headers, including a cut-short recording', () => {
  assert.deepEqual(wavInfo(makeWav({ ms: 1000 })), { sampleRate: 16000, channels: 1, bitsPerSample: 16, durationMs: 1000 });
  assert.deepEqual(wavInfo(makeWav({ sampleRate: 44100, channels: 2, ms: 500 })), { sampleRate: 44100, channels: 2, bitsPerSample: 16, durationMs: 500 });
  const cut = makeWav({ ms: 400 });
  cut.writeUInt32LE(0xffffffff, 40); // the size a recorder writes before it knows it
  assert.equal(wavInfo(cut).durationMs, 400);
  assert.equal(wavInfo(Buffer.from('not a wav at all')), null);
  assert.equal(wavInfo(null), null);
});
