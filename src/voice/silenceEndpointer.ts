/**
 * Amplitude-based take endpointing ("energy auto-stop"), adaptive to the
 * capture device's noise floor.
 *
 * Why adaptive: this fleet's extension-context mic delivers audio far below
 * any absolute threshold that also excludes room noise (Silero gated 27 s of
 * a real 40.76 s take; a fixed -45 dBFS gate never armed heardSpeech at all).
 * A running noise-floor estimate makes the gate relative: speech is anything
 * a margin above the floor, silence anything close to it — independent of how
 * quiet the device is.
 *
 * Why not SoX `silence` or server-side Silero: both misbehave on this fleet
 * (leading gate holds at low levels; trailing trim discards whole takes;
 * Silero's fixed model threshold gates speech). See memory notes 2026-12-06.
 *
 * Contract: fires at most once, and only after speech has been heard — a take
 * where the user clicked but never spoke must not auto-stop empty; the manual
 * stop stays available for that case.
 */

export interface SilenceEndpointerOptions {
  /** Seconds of consecutive below-floor audio that end the take. */
  silenceSec: number;
  /** dB above the noise floor that counts as speech. */
  speechMarginDb?: number;
  /** dB above the noise floor that still counts as silence. */
  silenceMarginDb?: number;
  onEnd: () => void;
  /** Clock injection point for tests. */
  now?: () => number;
}

export const SPEECH_MARGIN_DB = 10;
export const SILENCE_MARGIN_DB = 5;
/** Sliding window of ~33 chunks (~10 s at the 300 ms tail cadence). */
const FLOOR_WINDOW_SLOTS = 33;

export class SilenceEndpointer {
  private readonly opts: SilenceEndpointerOptions;
  private readonly speechMargin: number;
  private readonly silenceMargin: number;
  private fired = false;
  private heardSpeech = false;
  private silenceStartedAt: number | null = null;
  private recent: number[] = [];

  constructor(opts: SilenceEndpointerOptions) {
    this.opts = opts;
    this.speechMargin = opts.speechMarginDb ?? SPEECH_MARGIN_DB;
    this.silenceMargin = opts.silenceMarginDb ?? SILENCE_MARGIN_DB;
  }

  reset(): void {
    this.fired = false;
    this.heardSpeech = false;
    this.silenceStartedAt = null;
    this.recent = [];
  }

  /** Current noise-floor estimate in dBFS (diagnostics / tests). */
  floor(): number {
    return this.recent.length ? Math.min(...this.recent) : -Infinity;
  }

  /** True once a window above the speech margin has been seen. Partials gate
   *  on this: pre-speech silence chunks make whisper zh hallucinate
   *  "字幕:"-style text that then flashes in the composer (2026-12-06). */
  hasSpeech(): boolean {
    return this.heardSpeech;
  }

  /** Feed one s16LE PCM chunk. */
  feed(pcm: Buffer): void {
    if (this.fired || pcm.length < 2) {
      return;
    }
    const db = rmsDb(pcm);
    if (db === -Infinity) {
      return;
    }
    // Noise floor = quietest recent window (sliding min). One quiet window is
    // enough to set it, and a quiet gap inside loud speech keeps it honest.
    this.recent.push(db);
    if (this.recent.length > FLOOR_WINDOW_SLOTS) {
      this.recent.shift();
    }
    const floorDb = this.floor();
    if (db > floorDb + this.speechMargin) {
      this.heardSpeech = true;
      this.silenceStartedAt = null;
      return;
    }
    if (db > floorDb + this.silenceMargin) {
      return; // between margins: ambiguous, keep prior state, clock untouched
    }
    if (!this.heardSpeech) {
      return; // silent take: never auto-stop
    }
    const now = this.opts.now ? this.opts.now() : Date.now();
    if (this.silenceStartedAt === null) {
      this.silenceStartedAt = now;
      return;
    }
    if ((now - this.silenceStartedAt) / 1000 >= this.opts.silenceSec) {
      this.fired = true;
      this.opts.onEnd();
    }
  }
}

/** RMS of an s16LE buffer in dBFS (0 dBFS = full scale). */
export function rmsDb(pcm: Buffer): number {
  const n = pcm.length >> 1;
  if (n === 0) {
    return -Infinity;
  }
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2);
    sum += s * s;
  }
  const rms = Math.sqrt(sum / n);
  return rms <= 0 ? -Infinity : 20 * Math.log10(rms / 32768);
}