import { parseWav } from './WavInfo';

/**
 * Read newly appended PCM out of a WAV that is still being written.
 *
 * SoX/arecord create the header, then append samples, and only patch the
 * chunk sizes when the process exits. `parseWav` already treats a 0-size
 * data chunk as "the rest of the file", so polling the file yields each new
 * slice. 16-bit mono is the only layout the recorders produce; anything else
 * is left for the final file transcription.
 */
export interface WavTail {
  /** Byte offset of the PCM payload once the header has been seen. -1 until then. */
  dataOffset: number;
  /** PCM bytes already handed to the caller. */
  sent: number;
}

export function createWavTail(): WavTail {
  return { dataOffset: -1, sent: 0 };
}

export interface PcmSlice {
  pcm: Buffer;
  sampleRate: number;
}

/** Newly appended 16-bit mono PCM, or null when the header is incomplete or nothing new arrived. */
export function readNewPcm(buf: Buffer, tail: WavTail): PcmSlice | null {
  let info;
  try {
    info = parseWav(buf);
  } catch {
    return null;
  }
  if (info.bitsPerSample !== 16 || info.channels !== 1) {
    return null;
  }
  if (tail.dataOffset < 0) {
    tail.dataOffset = info.dataOffset;
  }
  const available = Math.max(0, info.dataBytes);
  const fresh = available - tail.sent;
  // Keep a trailing odd byte until its pair arrives so samples stay aligned.
  const take = fresh - (fresh % 2);
  if (take < 2) {
    return null;
  }
  const start = tail.dataOffset + tail.sent;
  const pcm = Buffer.from(buf.subarray(start, start + take));
  tail.sent += take;
  return { pcm, sampleRate: info.sampleRate };
}

/** Wrap raw 16-bit mono PCM in a WAV the existing STT endpoint already accepts. */
export function buildPcmWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * 16 kHz mono 16-bit. A partial waits for this much NEW audio, then sends only
 * that slice. 2s matches a measured ~1.6s decode of 2s on the local
 * large-v3-turbo server; shorter slices would queue faster than they finish,
 * and re-decoding the whole take would fall further behind.
 */
export const PARTIAL_MIN_BYTES = 16000 * 2 * 2;

/**
 * How far the live hypothesis may lag the finished file and still be committed
 * as the transcript. Longer than this and the tail was never sent, so the
 * final file transcription still runs.
 */
export const PARTIAL_TAIL_SLACK_BYTES = 16000 * 2 * 0.35;

export function shouldStartPartial(totalBytes: number, submittedBytes: number, inFlight: boolean): boolean {
  if (inFlight || totalBytes < PARTIAL_MIN_BYTES) {
    return false;
  }
  if (submittedBytes === 0) {
    return true;
  }
  return totalBytes - submittedBytes >= PARTIAL_MIN_BYTES;
}

/** True when the live hypothesis already covers the finished take, tail slack included. */
export function partialCoversTake(partialBytes: number, finalDataBytes: number): boolean {
  return partialBytes > 0 && finalDataBytes - partialBytes <= PARTIAL_TAIL_SLACK_BYTES;
}
