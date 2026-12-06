import * as assert from 'assert';
import {
  SilenceEndpointer,
  SPEECH_MARGIN_DB,
  SILENCE_MARGIN_DB,
  rmsDb,
} from '../voice/silenceEndpointer';

/** s16LE sine at ~dbTarget dBFS RMS, 220 Hz, `seconds` long.
 *  A sine's RMS is peak/√2, so compensate +3.01 dB when choosing the amplitude. */
function pcm(dbTarget: number, seconds: number, rate = 16000): Buffer {
  const amp = Math.round(32768 * Math.pow(10, (dbTarget + 3.01) / 20));
  const n = Math.round(rate * seconds);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 220 * i) / rate)), i * 2);
  }
  return buf;
}

const CHUNK = 0.3; // tail timer cadence in production is ~300 ms
const FLOOR = -60; // quiet-room noise floor for these fixtures

suite('SilenceEndpointer (adaptive floor)', () => {
  test('rmsDb tracks the generated level', () => {
    assert.ok(Math.abs(rmsDb(pcm(-20, CHUNK)) - -20) < 1);
    assert.ok(Math.abs(rmsDb(pcm(FLOOR, CHUNK)) - FLOOR) < 1);
  });

  test('silent take never fires and drives the floor down', () => {
    let t = 0;
    let ended = 0;
    const ep = new SilenceEndpointer({ silenceSec: 1, now: () => t, onEnd: () => ended++ });
    for (let i = 0; i < 10; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    assert.strictEqual(ended, 0);
    assert.ok(ep.floor() < FLOOR + 1, `floor should track noise, got ${ep.floor()}`);
  });

  test('speech then sustained silence fires once', () => {
    let t = 0;
    let ended = 0;
    const ep = new SilenceEndpointer({ silenceSec: 1, now: () => t, onEnd: () => ended++ });
    for (let i = 0; i < 3; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK)); // settle the floor
    }
    t += 300;
    ep.feed(pcm(FLOOR + SPEECH_MARGIN_DB + 5, CHUNK)); // speech
    for (let i = 0; i < 6; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    assert.strictEqual(ended, 1);
    for (let i = 0; i < 4; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    assert.strictEqual(ended, 1, 'fired endpointer stays frozen');
  });

  test('speech resets the silence clock', () => {
    let t = 0;
    let ended = 0;
    const ep = new SilenceEndpointer({ silenceSec: 1, now: () => t, onEnd: () => ended++ });
    for (let i = 0; i < 2; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    t += 300;
    ep.feed(pcm(FLOOR + 15, CHUNK));
    for (let i = 0; i < 2; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    t += 300;
    ep.feed(pcm(FLOOR + 15, CHUNK)); // speech again before silenceSec elapsed
    for (let i = 0; i < 2; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    assert.strictEqual(ended, 0);
    for (let i = 0; i < 5; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    assert.strictEqual(ended, 1);
  });

  test('ambiguous band neither fires nor resets the silence clock', () => {
    let t = 0;
    let ended = 0;
    const ep = new SilenceEndpointer({ silenceSec: 1, now: () => t, onEnd: () => ended++ });
    for (let i = 0; i < 3; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    t += 300;
    ep.feed(pcm(FLOOR + SPEECH_MARGIN_DB + 5, CHUNK)); // speech, arms
    const mid = FLOOR + SILENCE_MARGIN_DB + 2; // inside (silence, speech) band
    t += 300;
    ep.feed(pcm(mid, CHUNK)); // ambiguity right at silence onset must not start clock
    t += 300;
    ep.feed(pcm(FLOOR, CHUNK)); // clock starts here
    t += 300;
    ep.feed(pcm(mid, CHUNK)); // band window must not reset the clock
    t += 300;
    ep.feed(pcm(FLOOR, CHUNK));
    assert.strictEqual(ended, 0);
    for (let i = 0; i < 4; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    assert.strictEqual(ended, 1);
  });

  test('hasSpeech arms only after a window above the speech margin', () => {
    let t = 0;
    const ep = new SilenceEndpointer({ silenceSec: 1, now: () => t, onEnd: () => undefined });
    for (let i = 0; i < 3; i++) {
      t += 300;
      ep.feed(pcm(FLOOR, CHUNK));
    }
    assert.strictEqual(ep.hasSpeech(), false, 'silence must not arm');
    t += 300;
    ep.feed(pcm(FLOOR + SPEECH_MARGIN_DB + 5, CHUNK));
    assert.strictEqual(ep.hasSpeech(), true);
  });

  test('reset re-arms a fired endpointer', () => {
    let t = 0;
    let ended = 0;
    const ep = new SilenceEndpointer({ silenceSec: 1, now: () => t, onEnd: () => ended++ });
    const run = () => {
      for (let i = 0; i < 2; i++) {
        t += 300;
        ep.feed(pcm(FLOOR, CHUNK));
      }
      t += 300;
      ep.feed(pcm(FLOOR + 15, CHUNK));
      for (let i = 0; i < 5; i++) {
        t += 300;
        ep.feed(pcm(FLOOR, CHUNK));
      }
    };
    run();
    assert.strictEqual(ended, 1);
    ep.reset();
    run();
    assert.strictEqual(ended, 2);
  });
});