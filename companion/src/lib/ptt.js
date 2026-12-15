// Push to talk, as a pure state machine. The main process feeds it events (hotkey down/up from
// the global hook, a toggle press from the globalShortcut fallback, what the recorder reports, the
// upload's answer) and performs the effects it returns:
//   'start'  — tell the recorder to start
//   'stop'   — stop and deliver the audio (then feed { type: 'audio' })
//   'cancel' — stop and throw the audio away
//   'upload' — POST the audio to /v1/voice
//
// States: idle → recording → sending → idle (with transcript or error).

export const MIN_HOLD_MS = 250;      // shorter than this is an accidental tap: nothing is sent
export const MAX_RECORD_MS = 60_000; // a stuck key still ends the recording

export function initialPtt() {
  return { state: 'idle', startedAt: null, transcript: null, error: null, mode: 'hold' };
}

/**
 * pttReduce(state, event) → { state, effects }
 * Events: { type: 'down' | 'up' | 'toggle' | 'cancel' | 'tick' | 'audio' | 'recorder-error' | 'uploaded' | 'failed', at, … }
 */
export function pttReduce(s, ev, { minHoldMs = MIN_HOLD_MS, maxRecordMs = MAX_RECORD_MS } = {}) {
  const at = ev.at ?? Date.now();
  const to = (patch, effects = []) => ({ state: { ...s, ...patch }, effects });
  const same = () => ({ state: s, effects: [] });

  switch (ev.type) {
    case 'down':
      if (s.state === 'recording') return same(); // key repeat
      if (s.state === 'sending') return same();   // one utterance at a time
      return to({ state: 'recording', startedAt: at, error: null, transcript: null, mode: 'hold' }, ['start']);

    case 'up':
      if (s.state !== 'recording' || s.mode !== 'hold') return same();
      if (at - s.startedAt < minHoldMs) return to({ state: 'idle', startedAt: null }, ['cancel']);
      return to({ state: 'sending' }, ['stop']);

    case 'toggle':
      if (s.state === 'idle') return to({ state: 'recording', startedAt: at, error: null, transcript: null, mode: 'toggle' }, ['start']);
      if (s.state === 'recording') return to({ state: 'sending' }, ['stop']);
      return same();

    case 'cancel':
      if (s.state === 'recording') return to({ state: 'idle', startedAt: null }, ['cancel']);
      return same();

    case 'tick':
      if (s.state === 'recording' && at - s.startedAt >= maxRecordMs) return to({ state: 'sending' }, ['stop']);
      return same();

    case 'audio': {
      if (s.state !== 'sending') return same(); // cancelled meanwhile
      const size = Number(ev.size ?? ev.bytes?.byteLength ?? 0);
      if (!size) return to({ state: 'idle', startedAt: null, error: 'Nothing was recorded.' });
      return to({}, ['upload']);
    }

    case 'recorder-error':
      if (s.state === 'idle') return to({ error: ev.error || 'The microphone could not be used.' });
      return to({ state: 'idle', startedAt: null, error: ev.error || 'The microphone could not be used.' }, s.state === 'recording' ? ['cancel'] : []);

    case 'uploaded':
      return to({ state: 'idle', startedAt: null, transcript: ev.text ?? '', error: null });

    case 'failed':
      return to({ state: 'idle', startedAt: null, error: ev.error || 'Sending the recording failed.' });

    default:
      return same();
  }
}
