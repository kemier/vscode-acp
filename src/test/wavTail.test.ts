import * as assert from 'assert';
import { parseWav } from '../voice/WavInfo';
import {
  PARTIAL_MIN_BYTES,
  buildPcmWav,
  createWavTail,
  partialCoversTake,
  readNewPcm,
  shouldStartPartial,
} from '../voice/WavTail';

/** Header with a 0-size data chunk, the way SoX leaves a file it is still writing. */
function growingWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(0, 40);
  return Buffer.concat([header, pcm]);
}

suite('WavTail (live PCM while the recorder is still writing)', () => {
  test('each poll returns only the samples appended since the last one', () => {
    const tail = createWavTail();
    const first = Buffer.alloc(1000);
    first.writeInt16LE(1000, 0);
    const slice1 = readNewPcm(growingWav(first), tail);
    assert.ok(slice1);
    assert.strictEqual(slice1!.pcm.length, 1000);
    assert.strictEqual(slice1!.sampleRate, 16000);
    assert.strictEqual(readNewPcm(growingWav(first), tail), null);

    const more = Buffer.alloc(500);
    more.writeInt16LE(-2000, 0);
    const slice2 = readNewPcm(growingWav(Buffer.concat([first, more])), tail);
    assert.ok(slice2);
    assert.strictEqual(slice2!.pcm.length, 500);
    assert.strictEqual(slice2!.pcm.readInt16LE(0), -2000);
  });

  test('holds back a trailing odd byte until the sample is complete', () => {
    const tail = createWavTail();
    const odd = Buffer.alloc(5, 1);
    const slice = readNewPcm(growingWav(odd), tail);
    assert.ok(slice);
    assert.strictEqual(slice!.pcm.length, 4);
    const rest = readNewPcm(growingWav(Buffer.concat([odd, Buffer.from([2])])), tail);
    assert.ok(rest);
    assert.strictEqual(rest!.pcm.length, 2);
  });

  test('buildPcmWav round-trips through the WAV parser', () => {
    const pcm = Buffer.alloc(3200);
    pcm.writeInt16LE(4000, 0);
    const info = parseWav(buildPcmWav(pcm, 16000));
    assert.strictEqual(info.sampleRate, 16000);
    assert.strictEqual(info.dataBytes, 3200);
    assert.strictEqual(Math.round(info.durationSec * 10) / 10, 0.1);
  });

  test('partials wait for 2s and then for each further 2s, one request at a time', () => {
    assert.strictEqual(shouldStartPartial(PARTIAL_MIN_BYTES - 2, 0, false), false);
    assert.strictEqual(shouldStartPartial(PARTIAL_MIN_BYTES, 0, false), true);
    assert.strictEqual(shouldStartPartial(PARTIAL_MIN_BYTES * 2, PARTIAL_MIN_BYTES, true), false);
    assert.strictEqual(shouldStartPartial(PARTIAL_MIN_BYTES * 2, PARTIAL_MIN_BYTES, false), true);
  });

  test('a hypothesis within 0.35s of the finished file is complete enough to commit', () => {
    const file = 16000 * 2 * 5;
    assert.strictEqual(partialCoversTake(file - 16000 * 2 * 0.2, file), true);
    assert.strictEqual(partialCoversTake(file - 16000 * 2 * 1, file), false);
    assert.strictEqual(partialCoversTake(0, file), false);
  });
});
