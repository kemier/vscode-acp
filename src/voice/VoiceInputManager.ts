import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { AudioRecorder } from './AudioRecorder';
import { MciRecorder } from './MciRecorder';
import { chooseRecorderBackend } from './chooseRecorderBackend';
import { VoiceRecorder } from './VoiceRecorder';
import { COMPANION_INSTALL_HINT, CompanionRecorder, companionAvailable } from './CompanionRecorder';
import {
  transcribeAudioWithConf,
  transcribeWavBytesDetailed,
  warmupStt,
  SttConfig,
  SttError,
  normalizeTranscriptWhitespace,
} from './SttClient';
import { applyCorrections, shouldSkipCorrector, textSimilarity, VoiceMemoryStore } from './VoiceMemory';
import { correctTranscript, CorrectorConfig } from './CorrectorClient';
import { analyzeWavFile, describeWav, judgeTake } from './WavInfo';
import { buildPcmWav, shouldStartPartial } from './WavTail';
import { analyzeSpectrum, describeSpectrum, pcmToFloat } from './Spectrum';
import { SilenceEndpointer } from './silenceEndpointer';
import { log, logError } from '../utils/Logger';
import {
  otelDictationCorrectorEnd,
  otelDictationCorrectorStart,
  otelDictationEnd,
  otelDictationPropagation,
  otelDictationReceiveEnd,
  otelDictationStart,
  otelDictationSttEnd,
  otelDictationSttStart,
} from '../utils/OtelTrace';

/**
 * Voice input orchestrator for the per-agent chat composer.
 *
 * One recording at a time, bound to the agent session that was active when
 * recording started — if the user switches sessions mid-recording the take
 * is cancelled rather than leaking a transcript into the wrong agent's chat
 * (per-agent isolation is the whole point of the feature).
 *
 * State machine: idle → recording → transcribing → idle.
 * The webview mic button mirrors the state via VoiceEvent messages.
 *
 * PCM is forwarded while the take is still open (companion chunks over the
 * command channel, or a tail of the local WAV). Every ~2 s of new audio
 * triggers a rolling RE-DECODE of the whole take so far and the composer text
 * is REPLACED with that decode (a display hypothesis, not a ledger — slice
 * concatenation lost boundary words, 2026-12-06). On stop the finished file
 * is decoded once more and that decode is the transcript.
 */

export type VoiceState = 'idle' | 'recording' | 'transcribing';

/**
 * Where the microphone is captured.
 *  - 'auto': companion (client-side) recorder in remote windows when the
 *    companion extension is installed, extension-host recorder otherwise.
 *  - 'localCompanion': always require the companion (hard error if missing).
 *  - 'extensionHost': always record in this process (the old behaviour — right
 *    for local windows, or a remote host that genuinely has a mic).
 */
export type CaptureMode = 'auto' | 'localCompanion' | 'extensionHost';

export type VoiceEvent =
  | { type: 'state'; state: VoiceState }
  | { type: 'recordingReady'; elapsedMs: number; autoStop: boolean; streaming: boolean }
  | { type: 'partial'; text: string }
  | { type: 'transcript'; text: string; sessionId: string | null; autoSend: boolean }
  | { type: 'error'; message: string };

interface VoiceSettings {
  enabled: boolean;
  recordCommand: string;
  captureMode: CaptureMode;
  windowsRecorder: 'auto' | 'mci' | 'binary';
  maxDurationSec: number;
  silenceAutoStopSec: number;
  silenceThresholdPct: number;
  /** Amplitude-based auto-stop on captured PCM (independent of the SoX effect). */
  energyAutoStop: boolean;
  autoStopSilenceSec: number;
  autoSend: boolean;
  keepFailedTakes: boolean;
  /** 'none' | 'failed' | 'all' — which takes are copied to the debug folder. */
  keepTakes: string;
  warmupStt: boolean;
  /** Transcribe PCM while the user is still speaking. */
  streamPartials: boolean;
  stt: SttConfig;
  corrections: Record<string, string>;
  corrector: CorrectorConfig;
  memoryFile: string;
}

function readSettings(): VoiceSettings {
  const cfg = vscode.workspace.getConfiguration('acp.voice');
  return {
    enabled: cfg.get<boolean>('enabled', true),
    recordCommand: cfg.get<string>('recordCommand', ''),
    captureMode: cfg.get<CaptureMode>('captureMode', 'auto'),
    windowsRecorder: cfg.get<'auto' | 'mci' | 'binary'>('windowsRecorder', 'auto'),
    maxDurationSec: cfg.get<number>('maxDurationSec', 120),
    silenceAutoStopSec: cfg.get<number>('silenceAutoStopSec', 2.5),
    silenceThresholdPct: cfg.get<number>('silenceThresholdPct', 3),
    energyAutoStop: cfg.get<boolean>('energyAutoStop', true),
    autoStopSilenceSec: cfg.get<number>('autoStopSilenceSec', 2.5),
    autoSend: cfg.get<boolean>('autoSend', false),
    keepFailedTakes: cfg.get<boolean>('keepFailedTakes', false),
    keepTakes: cfg.get<string>('keepTakes', 'failed'),
    warmupStt: cfg.get<boolean>('stt.warmup', true),
    streamPartials: cfg.get<boolean>('streamPartials', true),
    stt: {
      endpoint: cfg.get<string>('stt.endpoint', 'http://127.0.0.1:8080/inference'),
      model: cfg.get<string>('stt.model', 'whisper-1'),
      apiKey: cfg.get<string>('stt.apiKey', ''),
      language: cfg.get<string>('stt.language', ''),
      prompt: cfg.get<string>('stt.prompt', ''),
      timeoutMs: cfg.get<number>('stt.timeoutMs', 180000),
    },
    corrections: cfg.get<Record<string, string>>('corrections', {}),
    corrector: {
      enabled: cfg.get<boolean>('corrector.enabled', false),
      endpoint: cfg.get<string>('corrector.endpoint', 'http://127.0.0.1:11434/v1/chat/completions'),
      model: cfg.get<string>('corrector.model', 'qwen2.5:7b'),
      apiKey: cfg.get<string>('corrector.apiKey', ''),
      timeoutMs: cfg.get<number>('corrector.timeoutMs', 15000),
      minConfidence: cfg.get<number>('corrector.minConfidence', 0.8),
    },
    memoryFile: cfg.get<string>('memoryFile', ''),
  };
}

export class VoiceInputManager {
  private state: VoiceState = 'idle';
  private recorder: VoiceRecorder | null = null;
  /** True while the backend is opening the device (no take exists yet). */
  private starting = false;
  /** Capture backend for the active take ('mci' disables silence auto-stop UI). */
  private hostBackend: 'mci' | 'binary' | null = null;
  /** True when the current/last take was captured by the client-side companion. */
  private usingCompanion = false;
  /** Amplitude endpointing for the active take; null when energyAutoStop is off. */
  private endpointer: SilenceEndpointer | null = null;
  /** Session that was active when recording started. */
  private boundSessionId: string | null = null;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private takeSeq = 0;
  private store: VoiceMemoryStore | null = null;
  /** Last inserted transcript awaiting the user's send/edit verdict. */
  private lastInsert: { stt: string; inserted: string; sessionId: string | null; ts: number } | null = null;
  /** PCM received since the take started, in arrival order. */
  private pcmChunks: Buffer[] = [];
  private pcmLen = 0;
  private submittedLen = 0;
  /** PCM bytes whose text is already in `liveText`. The stop path only decodes past this. */
  private confirmedLen = 0;
  private sampleRate = 16000;
  private streamPartials = false;
  /** Bumped on cancel so an in-flight partial cannot update the composer. */
  private partialEpoch = 0;
  private partialInFlight: Promise<void> | null = null;
  /** Stop is in progress: do not start another partial after the current one. */
  private closing = false;
  /**
   * Incremented every time a new recording starts. A stop path captures the
   * generation at entry and drops its late final transcript (and refuses to
   * clear boundSessionId) when the generation moved on — clicking the mic
   * through the funnel must not clobber the next take.
   */
  private stopGeneration = 0;
  /** Confirmed window transcripts joined for the live composer preview. */
  private liveText = '';
  /** Open dictation trace for the current take; undefined when tracing is off. */
  private dictationId: number | undefined;

  constructor(
    private readonly onEvent: (evt: VoiceEvent) => void,
    private readonly getActiveSessionId: () => string | undefined,
  ) {}

  get currentState(): VoiceState {
    return this.state;
  }

  /** Mic button handler: idle → start, recording → stop+transcribe, transcribing → click-through. */
  async toggle(): Promise<void> {
    if (this.state === 'transcribing') {
      // Click-through: start the next take immediately instead of swallowing
      // the click. The in-flight final transcript is dropped when it lands
      // (stopGeneration), because its text was already visible as live
      // partials and a late insert would clobber the new take's composer.
      log('[voice] mic click during transcribing — starting next take');
    }
    if (this.starting) {
      // The backend has not confirmed the device yet. Ignoring the click is the
      // only safe answer: the Windows MCI path needs 1–2 s (PowerShell launch +
      // Add-Type compile), and without this guard every extra click spawned an
      // additional concurrent take that then leaked until its duration cap.
      log('[voice] ignoring mic click — recorder is still starting');
      return;
    }
    if (this.state === 'recording') {
      await this.stopAndTranscribe();
      return;
    }
    await this.start();
  }

  private setState(state: VoiceState): void {
    this.state = state;
    this.onEvent({ type: 'state', state });
  }

  private fail(err: unknown, recorderStage = false): void {
    const base = err instanceof SttError || err instanceof Error ? err.message : String(err);
    // A capture failure in a remote window is almost always "no mic over there";
    // name the fix instead of leaving the user with an ALSA error.
    const message = recorderStage ? `${base}${this.hintSuffix()}` : base;
    logError(`[voice] ${message}`);
    this.finishDictation({ failed: true, reason: message });
    this.cleanup();
    this.setState('idle');
    this.onEvent({ type: 'error', message });
  }

  private beginDictation(retry = false): void {
    this.dictationId = otelDictationStart({
      sessionId: this.boundSessionId,
      sampleRate: this.sampleRate,
      retry,
    });
  }

  private finishDictation(opts: { output?: string; failed?: boolean; reason?: string }): void {
    if (this.dictationId === undefined) {
      return;
    }
    otelDictationEnd(this.dictationId, opts);
    this.dictationId = undefined;
  }

  private cleanup(): void {
    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
    this.starting = false;
    this.recorder?.cancel();
    this.recorder = null;
    this.boundSessionId = null;
    this.finishDictation({ failed: true, reason: 'cancelled' });
    this.resetStream();
  }

  /** Drop live-PCM state. Bumps the epoch so an in-flight partial cannot paint. */
  private resetStream(): void {
    this.partialEpoch++;
    this.closing = false;
    this.pcmChunks = [];
    this.pcmLen = 0;
    this.submittedLen = 0;
    this.confirmedLen = 0;
    this.sampleRate = 16000;
    this.liveText = '';
    this.partialInFlight = null;
    this.streamPartials = false;
    this.endpointer = null;
  }

  private onPcmChunk(pcm: Buffer, sampleRate: number): void {
    if (this.closing || this.state !== 'recording' || pcm.length < 2) {
      return;
    }
    if (sampleRate > 0) {
      this.sampleRate = sampleRate;
    }
    // Endpointing runs independently of partials: the PCM tail is forwarded
    // whenever either feature is on (see recorder.start wiring below).
    this.endpointer?.feed(pcm);
    if (!this.streamPartials) {
      return;
    }
    this.pcmChunks.push(pcm);
    this.pcmLen += pcm.length;
    this.maybePartial();
  }

  /** PCM from byte offset `start` inclusive to `end` exclusive. */
  private slicePcm(start: number, end: number): Buffer {
    const out = Buffer.alloc(Math.max(0, end - start));
    let pos = 0;
    let copied = 0;
    for (const chunk of this.pcmChunks) {
      const chunkEnd = pos + chunk.length;
      if (chunkEnd > start && pos < end) {
        const from = Math.max(0, start - pos);
        const to = Math.min(chunk.length, end - pos);
        copied += chunk.copy(out, copied, from, to);
      }
      pos = chunkEnd;
      if (pos >= end) {
        break;
      }
    }
    return out.subarray(0, copied);
  }

  /**
   * Re-decode the WHOLE take so far and REPLACE the live text with it.
   *
   * The old design decoded each ~2 s window on its own and appended the
   * result, so words straddling a window boundary lost their leading chars
   * and short fragments amplified language hallucinations (ko/ru into zh,
   * observed 2026-12-06). Re-decoding from zero removes both: no boundary,
   * no concatenation. The composer text is a display hypothesis, not a
   * ledger — replacing it is correct. Cost: on long takes a decode can
   * approach the ~2 s cadence; the in-flight guard then skips a cycle. The
   * final transcript never comes from here — stop() always decodes the
   * finished file once.
   */
  private maybePartial(): void {
    if (this.closing || this.state !== 'recording') {
      return;
    }
    // Gate partials on detected speech: a pre-speech slice is mostly silence,
    // and whisper zh turns near-silent audio into "字幕:"-style hallucinations
    // that flash in the composer until the next re-decode replaces them.
    if (this.endpointer && !this.endpointer.hasSpeech()) {
      return;
    }
    if (!shouldStartPartial(this.pcmLen, this.submittedLen, this.partialInFlight !== null)) {
      return;
    }
    const epoch = this.partialEpoch;
    // Whole take so far; submittedLen tracks what the last decode covered so
    // the cadence gate still waits for ~2 s of NEW audio between decodes.
    const end = this.pcmLen;
    const snapshot = this.slicePcm(0, end);
    this.submittedLen = end;
    const settings = readSettings();
    const wav = buildPcmWav(snapshot, this.sampleRate);
    this.partialInFlight = (async () => {
      const t0 = Date.now();
      const dictationId = this.dictationId;
      try {
        // Sized against measured partial latency, not against the worst case
        // anyone imagined. Real speech through the gateway (small + MPS, 2026-12-06):
        //
        //     2s → 1.17s   4s → 1.10s   6s → 1.32s   8s → 1.43s   10s → 1.53s
        //
        // ~1.1 s is fixed overhead and only ~0.04 s accrues per extra second, so
        // 6 s leaves ~4x headroom over the worst observed slice. This used to be
        // 20000 ms, which was set when a 2 s partial really did take 15.9 s on
        // cpu/large-v3; against today's numbers that let a wedged gateway stall
        // the composer for 20 s before surfacing anything.
        if (dictationId !== undefined) {
          otelDictationSttStart(dictationId, {
            isFinal: false,
            audioBytes: wav.length,
            sampleRate: this.sampleRate,
          });
        }
        const { text, engine } = await transcribeWavBytesDetailed(
          wav,
          settings.stt,
          6000,
          dictationId !== undefined ? otelDictationPropagation(dictationId) : undefined,
        );
        if (dictationId !== undefined) {
          if (!engine) {
            throw new SttError('Voice input: STT response did not report the engine model.');
          }
          otelDictationSttEnd(dictationId, { text, model: engine });
        }
        if (epoch !== this.partialEpoch || this.state !== 'recording') {
          return;
        }
        const clean = normalizeTranscriptWhitespace(text);
        if (!clean) {
          return;
        }
        // Replace, never append: this decode covers the whole take.
        this.liveText = applyCorrections(clean, settings.corrections);
        this.confirmedLen = end;
        log(`[voice] partial ${Date.now() - t0}ms, ${snapshot.length} bytes: ${this.liveText.slice(0, 80)}`);
        this.onEvent({ type: 'partial', text: this.liveText });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (dictationId !== undefined) {
          otelDictationSttEnd(dictationId, { failed: true, reason: message });
        }
        log(`[voice] partial skipped: ${message.slice(0, 160)}`);
      } finally {
        this.partialInFlight = null;
        if (epoch === this.partialEpoch && this.state === 'recording' && !this.closing) {
          this.maybePartial();
        }
      }
    })();
  }

  /**
   * Pick where the microphone is captured.
   *
   * In a remote window (Remote SSH / WSL / container) this extension host runs
   * on the remote machine, so a recorder spawned here listens to the server's
   * sound card — not the user's. When the client-side companion extension is
   * installed we drive it instead (capture local, transcription remote).
   */
  private async createRecorder(settings: VoiceSettings): Promise<VoiceRecorder> {
    const remote = Boolean(vscode.env.remoteName);
    const mode = settings.captureMode;

    if (mode === 'extensionHost') {
      this.usingCompanion = false;
      return this.createHostRecorder(settings);
    }

    const wantCompanion = mode === 'localCompanion' || (mode === 'auto' && remote);
    if (wantCompanion && (await companionAvailable())) {
      this.usingCompanion = true;
      this.hostBackend = null;
      return new CompanionRecorder();
    }
    if (mode === 'localCompanion') {
      throw new Error(`Voice input: ${COMPANION_INSTALL_HINT}`);
    }

    // auto + remote, companion missing: still try the extension host — a remote
    // workstation may genuinely have a mic — but remember to append the install
    // hint if it fails, which is the usual outcome on a headless server.
    this.usingCompanion = false;
    if (remote) {
      log(
        `[voice] remote window (${vscode.env.remoteName}) without the local-mic companion — ` +
          'recording on the remote host',
      );
    }
    return this.createHostRecorder(settings);
  }

  /** Local / remote extension-host capture (SoX or Windows MCI). */
  private async createHostRecorder(settings: VoiceSettings): Promise<VoiceRecorder> {
    const chosen = await chooseRecorderBackend({
      recordCommand: settings.recordCommand,
      recorderBackend: settings.windowsRecorder,
    });
    this.hostBackend = chosen.backend;
    log(`[voice] host recorder backend=${chosen.backend} (${chosen.reason})`);
    return chosen.backend === 'mci' ? new MciRecorder() : new AudioRecorder();
  }

  /** Remote windows without the companion get an actionable suffix on failures. */
  private hintSuffix(): string {
    if (this.usingCompanion || !vscode.env.remoteName) {
      return '';
    }
    return ` ${COMPANION_INSTALL_HINT}`;
  }

  private async start(): Promise<void> {
    const settings = readSettings();
    if (!settings.enabled) {
      this.onEvent({ type: 'error', message: 'Voice input is disabled (acp.voice.enabled).' });
      return;
    }

    this.boundSessionId = this.getActiveSessionId() ?? null;
    this.stopGeneration++;
    this.resetStream();
    this.streamPartials = settings.streamPartials;
    if (settings.energyAutoStop && settings.autoStopSilenceSec > 0) {
      this.endpointer = new SilenceEndpointer({
        silenceSec: settings.autoStopSilenceSec,
        onEnd: () => {
          if (this.state === 'recording' && !this.closing) {
            log('[voice] energy auto-stop: sustained silence — ending take');
            void this.stopAndTranscribe();
          }
        },
      });
    }
    const takeId = ++this.takeSeq;
    const dir = path.join(os.tmpdir(), 'vscode-acp-audio');
    const filePath = path.join(dir, `take-${Date.now()}-${takeId}.wav`);

    const recorder = await this.createRecorder(settings).catch((err) => {
      this.fail(err, true);
      return null;
    });
    if (!recorder) {
      return;
    }
    this.recorder = recorder;
    // Enter 'recording' BEFORE awaiting the backend: opening the device takes
    // 1–2 s on the Windows MCI path, and the mic button must show that the
    // click was accepted (it stays non-pulsing until 'recordingReady' says the
    // device is actually capturing).
    this.starting = true;
    this.setState('recording');
    try {
      await recorder.start(filePath, settings.recordCommand || undefined, {
        silenceAutoStopSec: settings.silenceAutoStopSec,
        silenceThresholdPct: settings.silenceThresholdPct,
        maxDurationSec: settings.maxDurationSec,
        onPcmChunk:
          settings.streamPartials || settings.energyAutoStop
            ? (pcm, sampleRate) => this.onPcmChunk(pcm, sampleRate)
            : undefined,
        onNaturalExit: () => {
          // SoX silence endpointing: user stopped talking → transcribe
          // without waiting for a second mic click.
          if (this.state === 'recording') {
            log('[voice] recorder exited on silence auto-stop — transcribing');
            void this.stopAndTranscribe();
          }
        },
        onAudioFlowing: (elapsedMs) => {
          // Bluetooth headsets take up to ~2s to switch A2DP→HFP and start
          // capturing — anything said before this moment is lost. The webview
          // shows "starting…" until this fires.
          log(`[voice] audio flowing after ${elapsedMs}ms`);
          // Silence endpointing is a SoX effect; the built-in Windows MCI
          // backend has no level metering, so don't advertise auto-stop there.
          const backend =
            recorder instanceof CompanionRecorder
              ? recorder.backend
              : this.hostBackend ?? 'binary';
          this.onEvent({
            type: 'recordingReady',
            elapsedMs,
            autoStop: settings.silenceAutoStopSec > 0 && backend !== 'mci',
            streaming: settings.streamPartials && backend !== 'mci',
          });
        },
        onAudioStalled: () => {
          // Recorder process is alive but no audio samples have arrived after
          // the stall window. On macOS this means TCC blocked mic access; on
          // other platforms it means the device is unavailable or held by
          // another process. Kill the process and surface a clear error so the
          // user is not left staring at a spinning "starting…" indicator.
          const micHint =
            process.platform === 'darwin'
              ? 'On macOS check System Settings → Privacy & Security → Microphone and enable Visual Studio Code.'
              : process.platform === 'win32'
                ? 'Check Settings → Privacy & security → Microphone and that the default input device works.'
                : 'Check microphone permissions and that the default capture device works.';
          log('[voice] audio stalled — no samples arriving; killing recorder');
          try {
            recorder.cancel();
          } catch {
            /* already gone */
          }
          this.fail(
            new Error(
              `Voice input: microphone not responding (${micHint})`,
            ),
            true,
          );
        },
      });
    } catch (err) {
      this.starting = false;
      this.fail(err, true);
      return;
    }
    this.starting = false;
    this.beginDictation();

    log(`[voice] recording started → ${filePath} (session=${this.boundSessionId ?? 'none'})`);

    // The STT backend unloads its model when idle and needs ~45–60 s to load it
    // again, which used to blow the request timeout on the first take after a
    // pause. Poke it with 120 ms of silence NOW so that load overlaps with the
    // user speaking instead of with the transcription request.
    if (settings.warmupStt) {
      void warmupStt(settings.stt);
    }

    // Hard cap so a forgotten mic never records forever.
    const maxMs = Math.max(5, settings.maxDurationSec) * 1000;
    this.maxDurationTimer = setTimeout(() => {
      if (this.state === 'recording') {
        log('[voice] max duration reached — auto-stopping');
        void this.stopAndTranscribe();
      }
    }, maxMs);
  }

  private async stopAndTranscribe(): Promise<void> {
    const recorder = this.recorder;
    if (!recorder) {
      return;
    }
    // Let the window already in flight finish and keep its text. A new window
    // must not start: whisper-server runs one file at a time, and the stop
    // path only decodes whatever that window did not cover.
    this.closing = true;
    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }

    let filePath: string;
    try {
      filePath = await recorder.stop();
    } catch (err) {
      this.fail(err, true);
      return;
    }
    this.recorder = null;
    await this.partialInFlight;
    this.partialEpoch++;

    // Per-agent isolation: refuse to transcribe into a different session.
    const activeNow = this.getActiveSessionId() ?? null;
    if (activeNow !== this.boundSessionId) {
      if (this.dictationId !== undefined) {
        otelDictationReceiveEnd(this.dictationId, {
          failed: true,
          reason: 'session changed while recording',
        });
      }
      fs.promises.unlink(filePath).catch(() => undefined);
      this.fail(new Error('Voice input: session changed while recording — take discarded.'));
      return;
    }

    const settings = readSettings();

    // Inspect the WAV before spending a round-trip on it. "Empty transcript"
    // used to be the single symptom of three different causes (too short /
    // silence / model returned nothing); the measured level separates them.
    let takeSummary = '';
    try {
      const bytes = fs.readFileSync(filePath);
      const info = analyzeWavFile(filePath);
      if (this.dictationId !== undefined) {
        otelDictationReceiveEnd(this.dictationId, {
          bytes: bytes.length,
          durationSec: info.durationSec,
          sampleRate: info.sampleRate,
          channels: info.channels,
        });
      }
      takeSummary = describeWav(info);
      // The spectrum is what distinguishes "quiet but fine" from "the device
      // delivered a different sample rate than the header claims" (Bluetooth
      // HFP), which makes Whisper return nothing at all.
      const spectrum = analyzeSpectrum(
        pcmToFloat(bytes, info.dataOffset, info.dataBytes, info.bitsPerSample, info.channels),
        info.sampleRate,
      );
      takeSummary = `${takeSummary}, ${describeSpectrum(spectrum)}`;
      log(`[voice] take: ${takeSummary}`);
      const verdict = judgeTake(info, this.usingCompanion);
      if (!verdict.ok) {
        this.keepFailedTake(filePath, settings.keepTakes !== 'none' && settings.keepFailedTakes);
        this.fail(new Error(verdict.message), true);
        return;
      }
    } catch (err) {
      // Analysis is diagnostic only — never block a take because of it.
      log(`[voice] could not analyse take: ${String(err)}`);
    }
    if (this.dictationId !== undefined) {
      otelDictationReceiveEnd(this.dictationId, {});
    }

    // The live text is a display hypothesis only. The transcript is always one
    // full decode of the finished file: slice-append concatenation lost
    // boundary words (2026-12-06), and the tail of a finished take is mostly
    // the silence that ended it.
    this.setState('transcribing');
    log(`[voice] transcribing ${filePath} via ${settings.stt.endpoint}`);
    const sttStart = Date.now();
    const gen = this.stopGeneration;
    try {
      const dictationId = this.dictationId;
      if (dictationId !== undefined) {
        let audioBytes = 0;
        try {
          audioBytes = fs.statSync(filePath).size;
        } catch {
          audioBytes = 0;
        }
        otelDictationSttStart(dictationId, {
          isFinal: true,
          audioBytes,
          sampleRate: this.sampleRate,
        });
      }
      const { text: rawText, minConf, engine } = await transcribeAudioWithConf(
        filePath,
        settings.stt,
        dictationId !== undefined ? otelDictationPropagation(dictationId) : undefined,
      );
      if (dictationId !== undefined) {
        if (!engine) {
          throw new SttError('Voice input: STT response did not report the engine model.');
        }
        otelDictationSttEnd(dictationId, {
          text: rawText,
          minConf,
          model: engine,
        });
      }
      log(`[voice] STT round-trip ${Date.now() - sttStart}ms`);
      // A click-through (new take started while this final decode ran) makes
      // this transcript stale: its text was already visible as live partials
      // and inserting it now would clobber the new take's composer.
      if (gen !== this.stopGeneration) {
        log('[voice] dropping stale final transcript — a new take started');
        if (dictationId !== undefined) {
          otelDictationEnd(dictationId, { failed: true, reason: 'superseded' });
        }
        return;
      }
      // A transcript that is wrong but non-empty can only be diagnosed from the
      // audio, so 'all' keeps successful takes next to their transcript.
      if (settings.keepTakes === 'all') {
        this.keepFailedTake(filePath, true, rawText);
      }
      await this.deliverTranscript(rawText, settings, gen, minConf);
    } catch (err) {
      if (gen !== this.stopGeneration) {
        log('[voice] dropping stale STT failure — a new take started');
        return;
      }
      if (this.dictationId !== undefined) {
        const message = err instanceof Error ? err.message : String(err);
        otelDictationSttEnd(this.dictationId, { failed: true, reason: message });
      }
      // The audio passed the level check, so an empty transcript here points at
      // the model/language rather than the microphone — say so, with numbers.
      if (err instanceof SttError && /timed out/i.test(err.message)) {
        logError(
          `[voice] STT timed out after ${Date.now() - sttStart}ms — the backend was probably ` +
            'loading its model (cold start measured at ~45-60s); raise acp.voice.stt.timeoutMs.',
        );
      }
      const enriched =
        err instanceof SttError && /empty transcript/i.test(err.message) && takeSummary
          ? new SttError(
              `${err.message} The recording itself looks usable (${takeSummary}), so check ` +
                `acp.voice.stt.model / acp.voice.stt.language, or speak closer to the mic.`,
            )
          : err;
      // Always keep a take the STT server refused: the audio is the only
      // evidence for why, and the normal path deletes it a line later.
      this.keepFailedTake(filePath, settings.keepTakes !== 'none');
      this.fail(enriched);
    } finally {
      // Never clear the binding of a take that started after this stop.
      if (gen === this.stopGeneration) {
        this.boundSessionId = null;
      }
      fs.promises.unlink(filePath).catch(() => undefined);
    }
  }

  /**
   * Voice Memory pipeline (arXiv:2607.26410) + delivery: deterministic
   * dictionary first, then the restraint-biased LLM corrector reading
   * memory.md, then insert into the composer. Shared by the normal path and
   * the retry command so both apply identical corrections.
   */
  private async deliverTranscript(
    rawText: string,
    settings: VoiceSettings,
    gen?: number,
    minConf?: number,
  ): Promise<void> {
    // Whisper often inserts `\n` / blank lines at pause boundaries; collapse
    // those before dictionary/corrector so the composer stays one flow.
    const dictationId = this.dictationId;
    const normalized = normalizeTranscriptWhitespace(rawText);
    let text = applyCorrections(normalized, settings.corrections);
    const dictChanged = text !== normalized;
    if (normalized !== rawText) {
      log(`[voice] whitespace normalized: ${rawText.slice(0, 80).replace(/\n/g, '\\n')} → ${normalized.slice(0, 80)}`);
    }
    if (dictChanged) {
      log(`[voice] dictionary corrections applied: ${normalized.slice(0, 80)} → ${text.slice(0, 80)}`);
    }
    if (settings.corrector.enabled && text.trim()) {
      // Confidence-gated selective correction (Naderi et al., Interspeech 2024;
      // arXiv 2310.11532): run the LLM corrector only when the transcript looks
      // suspect — low segment confidence or a dictionary hit. Memory rules fire
      // on mis-transcriptions, and mis-transcriptions are low-confidence by
      // definition, so a confident + dict-clean take skips the 7B round-trip.
      if (shouldSkipCorrector({ dictChanged, minConf, minConfidence: settings.corrector.minConfidence })) {
        log(
          `[voice] corrector skipped: minConf=${minConf === undefined ? 'n/a' : minConf.toFixed(2)} ` +
            `>= ${settings.corrector.minConfidence}, dict no-op`,
        );
      } else {
        // Time each half separately. A ~15 s gap between "STT round-trip" and
        // "transcript" was indistinguishable between "memory file is slow to
        // read" and "the LLM corrector is slow" until these existed; measuring
        // beat guessing (the first guess — a remote endpoint — was wrong).
        const t0 = Date.now();
        const memory = await this.getStore(settings.memoryFile).loadMemory();
        const memMs = Date.now() - t0;
        const t1 = Date.now();
        if (dictationId !== undefined) {
          otelDictationCorrectorStart(dictationId, {
            model: settings.corrector.model,
            input: text,
            parameters: { temperature: 0, stream: false },
          });
        }
        const res = await correctTranscript(
          text,
          memory,
          settings.corrector,
          dictationId !== undefined ? otelDictationPropagation(dictationId) : undefined,
        );
        if (dictationId !== undefined) {
          otelDictationCorrectorEnd(dictationId, {
            output: res.text,
            acted: res.acted,
            failed: res.failed,
            usage: res.usage,
          });
        }
        const corrMs = Date.now() - t1;
        log(
          `[voice] corrector: memory ${memMs}ms + llm ${corrMs}ms = ${memMs + corrMs}ms ` +
            `(acted=${res.acted}, endpoint=${settings.corrector.endpoint})`,
        );
        if (res.acted) {
          log(`[voice] corrector acted: ${text.slice(0, 80)} → ${res.text.slice(0, 80)}`);
        }
        text = res.text;
      }
    } else if (settings.corrector.enabled && !text.trim()) {
      log('[voice] corrector skipped: empty transcript');
    }
    log(`[voice] transcript (${text.length} chars): ${text.slice(0, 120)}`);
    if (gen !== undefined && gen !== this.stopGeneration) {
      log('[voice] dropping transcript — send happened while correcting');
      if (dictationId !== undefined) {
        otelDictationEnd(dictationId, { failed: true, reason: 'send during voice pipeline' });
      }
      this.setState('idle');
      return;
    }
    this.lastInsert = {
      stt: rawText,
      inserted: text,
      sessionId: this.boundSessionId,
      ts: Date.now(),
    };
    if (dictationId !== undefined) {
      otelDictationEnd(dictationId, { output: text });
      if (this.dictationId === dictationId) {
        this.dictationId = undefined;
      }
    }
    this.setState('idle');
    this.onEvent({
      type: 'transcript',
      text,
      sessionId: this.boundSessionId,
      autoSend: settings.autoSend,
    });
  }

  /** Directory holding takes that failed transcription (see keepFailedTake). */
  static failedTakeDir(): string {
    return path.join(os.tmpdir(), 'vscode-acp-audio', 'failed');
  }

  /**
   * Re-transcribe the most recent take that failed.
   *
   * The STT backend goes away intermittently (Ray Serve scales the Whisper
   * deployment to zero and answers 200 with `DeploymentUnavailableError`), and
   * losing what you just dictated to that is needlessly punishing — the audio
   * is on disk, so offer it back.
   */
  async retryLastTake(): Promise<void> {
    if (this.state !== 'idle') {
      this.onEvent({ type: 'error', message: 'Voice input: busy — finish the current take first.' });
      return;
    }
    const dir = VoiceInputManager.failedTakeDir();
    let newest: string | null = null;
    try {
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.wav'))
        .map((f) => path.join(dir, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      newest = files[0] ?? null;
    } catch {
      newest = null;
    }
    if (!newest) {
      this.onEvent({
        type: 'error',
        message: `Voice input: no failed take to retry (looked in ${dir}).`,
      });
      return;
    }

    const settings = readSettings();
    this.boundSessionId = this.getActiveSessionId() ?? null;
    this.beginDictation(true);
    this.setState('transcribing');
    log(`[voice] retrying kept take ${newest}`);
    const t0 = Date.now();
    try {
      const dictationId = this.dictationId;
      if (dictationId !== undefined) {
        let audioBytes = 0;
        try {
          audioBytes = fs.statSync(newest).size;
        } catch {
          audioBytes = 0;
        }
        otelDictationSttStart(dictationId, {
          isFinal: true,
          audioBytes,
          sampleRate: this.sampleRate,
        });
      }
      const { text: rawText, engine } = await transcribeAudioWithConf(
        newest,
        settings.stt,
        dictationId !== undefined ? otelDictationPropagation(dictationId) : undefined,
      );
      if (dictationId !== undefined) {
        if (!engine) {
          throw new SttError('Voice input: STT response did not report the engine model.');
        }
        otelDictationSttEnd(dictationId, { text: rawText, model: engine });
      }
      log(`[voice] retry STT round-trip ${Date.now() - t0}ms`);
      await this.deliverTranscript(rawText, settings);
    } catch (err) {
      if (this.dictationId !== undefined) {
        const message = err instanceof Error ? err.message : String(err);
        otelDictationSttEnd(this.dictationId, { failed: true, reason: message });
      }
      this.fail(err);
    } finally {
      this.boundSessionId = null;
    }
  }

  /**
   * The user sent a message while a take was still recording / transcribing /
   * correcting: drop everything in flight and return the mic to idle, so no
   * late transcript lands in the composer after the send (field complaint,
   * 2026-12-06). Bumping stopGeneration makes the running stopAndTranscribe
   * skip its now-stale delivery; cancelPending covers the corrector window
   * via the gen check in deliverTranscript.
   */
  cancelPendingTranscript(): void {
    if (this.state !== 'recording' && this.state !== 'transcribing') {
      return;
    }
    this.stopGeneration++;
    this.finishDictation({ failed: true, reason: 'send during voice pipeline' });
    this.cleanup();
    this.setState('idle');
    log('[voice] send during voice pipeline — in-flight take cancelled, transcript dropped');
  }

  /**
   * Copy a rejected take somewhere stable so it can be played back. Debugging a
   * silent Bluetooth take is guesswork without the actual file, and the normal
   * path deletes it immediately.
   */
  private keepFailedTake(filePath: string, enabled: boolean, transcript?: string): void {
    if (!enabled) {
      return;
    }
    try {
      const dir = VoiceInputManager.failedTakeDir();
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, path.basename(filePath));
      fs.copyFileSync(filePath, dest);
      if (transcript !== undefined) {
        // Sidecar: what the model heard, next to what was recorded.
        fs.writeFileSync(`${dest}.txt`, transcript, 'utf8');
      }
      log(`[voice] kept take → ${dest}`);
      // Keep only the newest few: these are diagnostics, not an archive.
      const kept = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.wav'))
        .map((f) => path.join(dir, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      for (const stale of kept.slice(5)) {
        fs.promises.unlink(stale).catch(() => undefined);
        fs.promises.unlink(`${stale}.txt`).catch(() => undefined);
      }
    } catch (err) {
      log(`[voice] could not keep failed take: ${String(err)}`);
    }
  }

  private storeMemoryFile = '';
  private getStore(memoryFile: string): VoiceMemoryStore {
    if (!this.store || this.storeMemoryFile !== memoryFile) {
      this.store = new VoiceMemoryStore(memoryFile);
      this.storeMemoryFile = memoryFile;
    }
    return this.store;
  }

  /**
   * Called by the webview provider when a prompt is sent. If the send matches
   * a recent voice insert for the same session, record the outcome: verbatim
   * send = 'accept' (corrector must not touch such text), edited send =
   * 'edited' (learning signal for the review command).
   */
  captureFeedback(sentText: string, sessionId: string | undefined): void {
    const li = this.lastInsert;
    if (!li) {
      return;
    }
    if ((sessionId ?? null) !== li.sessionId) {
      return; // prompt belongs to a different session — keep waiting
    }
    if (Date.now() - li.ts > 10 * 60_000) {
      this.lastInsert = null; // stale — the user clearly moved on
      return;
    }
    this.lastInsert = null;
    // 'accept' = verbatim; 'edited' = corrected a few tokens (learning
    // signal); 'replaced' = wholesale rewrite — the user re-dictated or typed
    // a different message, which is NOT a correction signal. Mining rules
    // from replacements produced poison rules (为什么→why) in the first
    // real optimizer run.
    const kind = sentText.includes(li.inserted)
      ? 'accept'
      : textSimilarity(sentText, li.inserted) >= 0.35
        ? 'edited'
        : 'replaced';
    log(`[voice] feedback: ${kind} (stt=${li.stt.length}ch, inserted=${li.inserted.length}ch)`);
    // The store was already resolved with the active memoryFile setting when
    // the transcript was inserted — reuse it as-is.
    const store = this.store ?? this.getStore('');
    void store.appendFeedback({
      ts: Date.now(),
      sessionId: li.sessionId,
      stt: li.stt,
      inserted: li.inserted,
      final: kind === 'edited' ? sentText : undefined,
      kind,
    });
  }

  /** Cancel any in-flight recording/transcription (webview dispose, session switch). */
  cancel(): void {
    if (this.state === 'idle') {
      return;
    }
    log('[voice] cancelled');
    this.finishDictation({ failed: true, reason: 'cancelled' });
    this.cleanup();
    this.setState('idle');
  }

  dispose(): void {
    this.cancel();
  }
}
