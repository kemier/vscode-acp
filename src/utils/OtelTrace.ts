/**
 * OpenTelemetry span tracing for the ACP session flow. No-op unless an OTLP/HTTP
 * traces endpoint is configured: the `acp.otel.endpoint` setting (the undeclared
 * `acp-client.otelEndpoint` key from the first version is still honoured), else
 * the `OTEL_TRACES_ENDPOINT` environment variable — e.g.
 * http://localhost:4318/v1/traces for otel-desktop-viewer / Jaeger.
 *
 * Span shapes:
 *   acp.session                 one per ACP session (ends when the session closes)
 *   invoke_agent                one per session/prompt round-trip — its own trace root
 *     └─ execute_tool <title>   one per ACP tool call, from `tool_call` until the
 *                               `tool_call_update` that reports a terminal status
 *
 * Tool calls from EVERY adapter (claude-code-acp, codex-acp, pi-acp, …) arrive as
 * ACP session/update notifications, so wiring at the SessionUpdateHandler choke
 * point captures them all without touching the adapters. Parents are threaded
 * explicitly (`trace.setSpan(ROOT_CONTEXT, parent)` + startSpan's context
 * argument) — no context manager or auto-instrumentation.
 *
 * The provider is private to this extension and is deliberately NOT registered
 * as the global tracer provider: the extension host is shared by every installed
 * extension, and @opentelemetry/api keeps its global under one process-wide symbol.
 * Registering there would either fail ("Attempted duplicate registration of API:
 * trace") when another extension got there first — and our spans would then go to
 * that extension's tracer — or capture the spans of every other extension that
 * uses the global API.
 *
 * Failure attribution: the first span with ERROR status names the layer that broke
 * — a failed turn (upstream 503/transport) marks the turn span; a failed tool
 * marks its execute_tool span.
 */
import {
  context,
  trace,
  ROOT_CONTEXT,
  Span,
  SpanKind,
  SpanStatusCode,
  Tracer,
  type Context,
  type ContextManager,
} from '@opentelemetry/api';
import { BasicTracerProvider, SimpleSpanProcessor, type SpanExporter } from '@opentelemetry/sdk-trace-base';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { log } from '../utils/Logger';
import * as vscode from 'vscode';

let provider: BasicTracerProvider | undefined;
let tracer: Tracer | undefined;

/** Per-extension-host client instance id (stable across sessions). */
const CLIENT_ID = randomUUID().slice(0, 8);

let otelUserId = 'zaedinzeng';

/** Client attribution attrs stamped on every span this module emits. */
/**
 * Client attribution + Langfuse queryable identity attrs stamped on EVERY span
 * (docs checklist): client.*, user.id, version/release/environment.
 */
function clientAttrs(): Record<string, string | string[]> {
  return {
    'client.name': 'vscode-acp',
    'client.id': CLIENT_ID,
    // Which editor host exports (VS Code and Cursor report the same client.name);
    // distinguishes otherwise-identical spans in Langfuse.
    'client.editor': clientEditorName(),
    'langfuse.user.id': otelUserId,
    'langfuse.version': EMITTER_VERSION,
    'langfuse.release': EMITTER_VERSION,
    'langfuse.environment': EMITTER_ENV,
    // Propagation (docs #propagating-attributes): tags on EVERY span, not just
    // the root, so cross-observation filtering works.
    'langfuse.trace.tags': ['client:vscode-acp'],
  };
}

const EMITTER_VERSION = (() => {
  try {
    // out/utils/OtelTrace.js -> ../../package.json = extension root manifest
    return String((require('../../package.json') as { version?: string }).version ?? '0');
  } catch {
    return '0';
  }
})();
const EMITTER_ENV =
  vscode.workspace.getConfiguration('acp').get<string>('otel.environment')?.trim() ||
  process.env.OTEL_ENVIRONMENT?.trim() ||
  'default';

function clientEditorName(): string {
  try {
    return vscode.env?.appName || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The configured OTLP traces endpoint, or '' when tracing is off. */
function configuredEndpoint(): string {
  // Settings win over env: the extension host's env is hard to set for a GUI
  // launch, while a settings.json value is not.
  const declared = vscode.workspace.getConfiguration('acp').get<string>('otel.endpoint');
  const legacy = vscode.workspace.getConfiguration('acp-client').get<string>('otelEndpoint');
  for (const value of [declared, legacy, process.env.OTEL_TRACES_ENDPOINT]) {
    const url = String(value ?? '').trim();
    if (url) {
      return url;
    }
  }
  return '';
}

/** Extra headers for the OTLP exporter (`acp.otel.headers`, e.g. collector auth). */
function configuredHeaders(): Record<string, string> {
  const raw = vscode.workspace.getConfiguration('acp').get<Record<string, unknown>>('otel.headers');
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (typeof value === 'string' && value) {
      out[key] = value;
    }
  }
  return out;
}

/** Parse a KEY=VALUE env file (the unified `~/.config/langfuse/env` shape). */
export function parseLangfuseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Langfuse OTLP traces target from credentials — pure so tests can drive it
 * without the vscode configuration surface. Returns null when incomplete.
 */
export function buildLangfuseTarget(creds: {
  publicKey: string;
  secretKey: string;
  host?: string;
}): { url: string; headers: Record<string, string> } | null {
  const publicKey = creds.publicKey.trim();
  const secretKey = creds.secretKey.trim();
  if (!publicKey || !secretKey) {
    return null;
  }
  const host = (creds.host ?? '').trim() || 'https://cloud.langfuse.com';
  const base = host.replace(/\/+$/, '');
  const url = base.endsWith('/v1/traces')
    ? base
    : base.endsWith('/api/public/otel')
      ? `${base}/v1/traces`
      : `${base}/api/public/otel/v1/traces`;
  const token = Buffer.from(`${publicKey}:${secretKey}`).toString('base64');
  return {
    url,
    headers: {
      Authorization: `Basic ${token}`,
      'x-langfuse-ingestion-version': '4',
    },
  };
}

/**
 * Resolve Langfuse credentials: process env → the unified env file
 * (`~/.config/langfuse/env`, overridable with `ACP_LANGFUSE_ENV_FILE`).
 */
function resolveLangfuseCreds(): { publicKey: string; secretKey: string; host: string } {
  let fromFile: Record<string, string> = {};
  const filePath =
    process.env.ACP_LANGFUSE_ENV_FILE?.trim() || join(homedir(), '.config', 'langfuse', 'env');
  try {
    fromFile = parseLangfuseEnvFile(readFileSync(filePath, 'utf8'));
  } catch {
    /* missing/unreadable file = no file-based credentials */
  }
  const pick = (key: string): string =>
    process.env[key]?.trim() || fromFile[key]?.trim() || '';
  return {
    publicKey: pick('LANGFUSE_PUBLIC_KEY'),
    secretKey: pick('LANGFUSE_SECRET_KEY'),
    host: pick('LANGFUSE_HOST') || pick('LANGFUSE_BASE_URL'),
  };
}

/**
 * Minimal AsyncLocalStorage-backed context manager (same shape as
 * @opentelemetry/context-async-hooks, without the dependency). Without a
 * registered manager every context.active() in the extension host is
 * ROOT_CONTEXT, so ambient propagation silently no-ops — e.g.
 * MemoryHttpClient.withTraceparent never finds the turn span and memory
 * recall/capture calls reach the gateway without a traceparent, leaving
 * their spans as orphan roots instead of nesting under the turn trace.
 */
const otelContextStorage = new AsyncLocalStorage<Context>();

class NodeContextManager implements ContextManager {
  active(): Context {
    return otelContextStorage.getStore() ?? ROOT_CONTEXT;
  }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    void thisArg;
    return otelContextStorage.run(ctx, fn, ...args) as ReturnType<F>;
  }
  bind<T>(ctx: Context, target: T): T {
    if (typeof target !== 'function') {
      return target;
    }
    const fn = target as unknown as (...args: unknown[]) => unknown;
    return ((...args: unknown[]) => otelContextStorage.run(ctx, fn, ...args)) as unknown as T;
  }
  enable(): this {
    return this;
  }
  disable(): this {
    return this;
  }
}

function install(exporter: SpanExporter): void {
  context.setGlobalContextManager(new NodeContextManager());
  provider = new BasicTracerProvider({
    // Without this the viewer groups our spans under the extension-host
    // executable path (defaultServiceName() = unknown_service:<argv0>).
    resource: resourceFromAttributes({ 'service.name': 'vscode-acp' }),
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  tracer = provider.getTracer('vscode-acp');
}

/** Lazily install the OTLP pipeline; returns false when tracing is disabled. */
function ensureInit(): boolean {
  if (tracer) {
    return true;
  }
  const headers = configuredHeaders();
  // `acp.otel.langfuse` wins over the raw endpoint: Langfuse needs the Basic
  // auth header built from the unified env file, which a bare URL cannot carry.
  if (vscode.workspace.getConfiguration('acp').get<boolean>('otel.langfuse')) {
    const target = buildLangfuseTarget(resolveLangfuseCreds());
    if (target) {
      install(new OTLPTraceExporter({ url: target.url, headers: { ...target.headers, ...headers } }));
      log(`[otel] session tracing enabled → langfuse ${target.url}`);
      console.log(`[otel] session tracing enabled → langfuse ${target.url}`);
      return true;
    }
    log('[otel] acp.otel.langfuse is on but LANGFUSE_PUBLIC_KEY/SECRET_KEY are incomplete — tracing off');
    return false;
  }
  const url = configuredEndpoint();
  if (!url) {
    return false;
  }
  install(new OTLPTraceExporter({ url, headers }));
  log(`[otel] session tracing enabled → ${url}`);
  console.log(`[otel] session tracing enabled → ${url}`);
  return true;
}

/** Test seam: export spans to `exporter` without reading settings. */
export function initOtelForTesting(exporter: SpanExporter): void {
  registry.clear();
  install(exporter);
}

interface SessionTrace {
  turn?: Span;
  tools: Map<string, Span>;
  agentName?: string;
  /** Model of the open turn (otelTurnStart), for the per-iteration chat spans. */
  model?: string;
  /** Open generation span of the current iteration (model "thinking" step). */
  chat?: Span;
  /** Iteration counter within the open turn (1-based). */
  chatCount: number;
  /** Deadline guard: force-end the live turn root if the turn never ends. */
  turnWatchdog?: ReturnType<typeof setTimeout>;
  /** Wall-clock of the first streamed chunk of the open iteration (TTFT). */
  chatFirstChunkAt?: number;
  /** Accumulated streamed text of the open iteration (Output panel). */
  chatText?: string;
  /** Accumulated streamed text of the whole turn (root Output panel). */
  turnText?: string;
}
const registry = new Map<string, SessionTrace>();

/** Langfuse Users page grouping key; overridable via `acp.otel.userId`. */

function startChild(parent: Span, name: string, attrs: Record<string, string>): Span {
  const ctx = trace.setSpan(ROOT_CONTEXT, parent);
  return tracer!.startSpan(name, { kind: SpanKind.INTERNAL, attributes: attrs }, ctx);
}

/**
 * Open the generation span of the current iteration ("the model thinks").
 *
 * The IDE side never sees model calls (they happen in the CLI subprocess, whose
 * proxy spans land on separate traces), so without these the turn graph shows
 * tool-to-tool with no llm nodes in between. Boundaries are update-driven: open
 * at turn start and after each terminal tool_call_update, closed at the next
 * tool dispatch and at turn end. Metadata only — no content, no gate needed.
 */
function openChat(s: SessionTrace, sessionId: string): void {
  if (!s.turn || !tracer) {
    return;
  }
  s.chatCount += 1;
  s.chatFirstChunkAt = undefined;
  s.chatText = undefined;
  s.chat = startChild(s.turn, `chat ${s.model ?? 'model'}`, {
    'gen_ai.operation.name': 'chat',
    'langfuse.observation.type': 'generation',
    ...(s.model ? { 'gen_ai.request.model': s.model } : {}),
    'acp.iteration': String(s.chatCount),
    'langfuse.session.id': sessionId,
    // The extension never sees the request payload, so there is no true input
    // for this iteration; an empty array reads as "none recorded" instead of
    // the viewer's "undefined".
    'langfuse.observation.input': '[]',
    ...clientAttrs(),
  });
}

function closeChat(s: SessionTrace): void {
  if (s.chat) {
    // Time To First Token: the first streamed chunk the extension saw for this
    // iteration (ACP agent_message_chunk / agent_thought_chunk). Langfuse's TTFT
    // column = completion_start_time − span start.
    if (s.chatFirstChunkAt !== undefined) {
      s.chat.setAttribute(
        'langfuse.observation.completion_start_time',
        new Date(s.chatFirstChunkAt).toISOString(),
      );
      s.chatFirstChunkAt = undefined;
    }
    // Output panel: the streamed assistant text of this iteration (capped).
    if (s.chatText) {
      s.chat.setAttribute('langfuse.observation.output', capText(s.chatText, CHAT_OUTPUT_CAP));
      s.turnText = `${s.turnText ?? ''}${s.chatText}`;
      s.chatText = undefined;
    }
    s.chat.end();
    s.chat = undefined;
  }
}

/**
 * Stamp per-call token usage onto the open iteration's chat span, so Langfuse
 * computes cost for IDE-hosted sessions (the extension never sees the request
 * payload or the tokens otherwise). The bridge (claude-code-acp) forwards the
 * CLI's per-call breakdown on its `usage_update` session/update.
 */
export function otelChatUsage(
  sessionId: string,
  usage: { input?: number; output?: number; cacheRead?: number },
): void {
  const s = registry.get(sessionId);
  if (!s?.chat) {
    return;
  }
  const attrs: Record<string, string> = {};
  if (usage.input && usage.input > 0) attrs['gen_ai.usage.input_tokens'] = String(usage.input);
  if (usage.output && usage.output > 0) attrs['gen_ai.usage.output_tokens'] = String(usage.output);
  if (usage.cacheRead && usage.cacheRead > 0) {
    attrs['gen_ai.usage.cache_read.input_tokens'] = String(usage.cacheRead);
  }
  if (Object.keys(attrs).length > 0) {
    s.chat.setAttributes(attrs);
  }
}

/**
 * Backfill the turn's model once it becomes known: the model list arrives
 * asynchronously (SessionManager sets `session.models` after the adapter
 * responds), often after turn start. Future chat spans get it, and the OPEN
 * chat span's gen_ai.request.model is stamped so its Langfuse row shows the
 * Provided Model Name instead of "—".
 */
export function otelSetTurnModel(sessionId: string, modelId: string | null | undefined): void {
  const s = registry.get(sessionId);
  const id = modelId?.trim();
  if (!s || !id) {
    return;
  }
  s.model = id;
  s.chat?.setAttribute('gen_ai.request.model', id);
}

/**
 * Stamp the first streamed chunk of the open iteration's chat span and
 * accumulate its text for the Langfuse Output panel.
 * Called from the session/update choke point on agent_message_chunk /
 * agent_thought_chunk; the TTFT stamp is idempotent per iteration (only the
 * first chunk counts), the text accumulates up to the cap.
 */
export function otelChatFirstChunk(sessionId: string, text?: string): void {
  const s = registry.get(sessionId);
  if (!s?.chat) {
    return;
  }
  if (s.chatFirstChunkAt === undefined) {
    s.chatFirstChunkAt = Date.now();
  }
  if (text) {
    s.chatText = `${s.chatText ?? ''}${text}`.slice(0, CHAT_OUTPUT_CAP);
  }
}

const CHAT_OUTPUT_CAP = 16384;

export function otelSessionStart(sessionId: string, agentName: string, _cwd: string): void {
  // No span here on purpose. Langfuse v4 derives trace-level metadata (name,
  // input/output) from the ROOT span, and a root that stays open for a whole
  // session never arrives while the session is live — leaving every trace of
  // that session nameless and unfindable (langfuse issues #12984/#11127
  // family). Instead each turn is its own trace with an ended root (see
  // otelTurnStart), and session-level grouping goes through the
  // `langfuse.session.id` attribute, which the Sessions page groups by.
  // The registry entry is the cross-reload correlation key holder.
  otelUserId =
    vscode.workspace.getConfiguration('acp').get<string>('otel.userId')?.trim() || 'zaedinzeng';
  registry.set(sessionId, { tools: new Map(), agentName, chatCount: 0 });
}

/**
 * Ambient context with the current turn's root span active — undefined when
 * tracing is off or no turn span exists. Wrap memory recall/capture (and the
 * agent prompt stream) in it so MemoryHttpClient.withTraceparent picks the
 * turn's span context up: gateway-side embedding/L1 spans then nest under
 * the turn trace instead of appearing as standalone roots.
 */
export function otelTurnContext(sessionId: string): Context | undefined {
  const s = registry.get(sessionId);
  if (!s?.turn || !tracer) {
    return undefined;
  }
  return trace.setSpan(ROOT_CONTEXT, s.turn);
}

/** Run fn inside the turn's context when one exists; otherwise run it directly. */
export function runWithTurnContext<T>(sessionId: string, fn: () => T): T {
  const ctx = otelTurnContext(sessionId);
  return ctx ? context.with(ctx, fn) : fn();
}

/** Run fn inside an already-captured context (capture path: the turn span may
 *  have ended by the time the capture fires — an ended span is still a valid
 *  parent, children nest under it regardless). */
export function runWithContext<T>(ctx: Context | undefined, fn: () => T): T {
  return ctx ? context.with(ctx, fn) : fn();
}

/**
 * W3C trace context for one turn, as HTTP/`_meta` fields.
 *
 * The turn's root span is the trace root (see otelTurnStart), so anything that
 * propagates this carries the caller's trace into a DIFFERENT process — which
 * is otherwise the exact place the chain breaks:
 *
 *   - `_meta.traceparent` on `session/prompt` → agent-cli-acp puts it in the
 *     spawned CLI's environment, so agent-core's run span joins this trace
 *     instead of starting its own (see agent-cli-acp's prompt handler);
 *   - `traceparent` + `x-session-id` on the direct `:8317` fetches
 *     (summarize-session, fork) → the proxy's server span nests under the turn
 *     too, instead of becoming an orphan root.
 *
 * `x-session-id` is the ACP session id (a UUID). agent-core then propagates the
 * SAME value to the proxy, so all three processes agree on the session and
 * Langfuse's Sessions view shows one conversation instead of two.
 *
 * Empty when tracing is off or no turn span exists — callers merge the result
 * unconditionally.
 */
export function otelTurnPropagation(sessionId: string): Record<string, string> {
  const s = registry.get(sessionId);
  const sc = s?.turn?.spanContext();
  if (!sc?.traceId || !sc?.spanId) {
    return {};
  }
  const flags = (sc.traceFlags & 1) === 1 ? '01' : '00';
  return {
    traceparent: `00-${sc.traceId}-${sc.spanId}-${flags}`,
    'x-session-id': sessionId,
  };
}

/**
 * `_meta` payload for `session/prompt`.
 *
 * Same values as `otelTurnPropagation`, but `sessionId` is spelled the way ACP
 * implementors read it — `_meta` is a JSON object for ACP extensions, not an
 * HTTP header bag, so repeating the header name there would be confusing.
 */
export function otelTurnMeta(sessionId: string): Record<string, string> {
  const propagation = otelTurnPropagation(sessionId);
  const meta: Record<string, string> = {};
  if (propagation.traceparent) {
    meta.traceparent = propagation.traceparent;
    meta.sessionId = sessionId;
  }
  return meta;
}

export function otelTurnStart(sessionId: string, text: string, modelId?: string): void {
  const s = registry.get(sessionId);
  if (!s || !ensureInit()) {
    return;
  }
  // Flat-table Trace Name: v4 derives nothing for an AGENT-type root on its
  // own, so without this the Traces table shows "—" for every turn trace.
  // Stable operation identity (OTel GenAI semconv: invoke_agent {agent.name};
  // Langfuse: keep dynamic values out of names) — the prompt goes in the
  // Input panel, not in the name.
  const stableName = `invoke_agent ${s.agentName ?? 'agent'}`;
  const attrs: Record<string, string | string[]> = {
    'gen_ai.operation.name': 'invoke_agent',
    'acp.prompt_preview': text.slice(0, 120),
    'acp.session_id': sessionId,
    // Langfuse Sessions page groups traces by this key (same key agent-core
    // emits); replaces the old long-lived session span.
    'langfuse.session.id': sessionId,
    // Trace-level tags (Langfuse reads them off the root span) and the Users
    // page grouping key.
    'langfuse.trace.tags': ['client:vscode-acp', `agent:${s.agentName ?? 'unknown'}`],
    'langfuse.user.id': otelUserId,
    'langfuse.trace.name': stableName,
    ...clientAttrs(),
  };
  if (modelId) {
    attrs['acp.model'] = modelId;
  }
  // One trace per TURN with an immediately-ended header root: the header
  // carries the name + prompt input and ENDS at turn start, so the trace has
  // its root (and name) from the first child onward. This is deliberate —
  // making the root live for the whole turn meant a sendPrompt promise that
  // never settles (stalled agent stream) skipped the finally block, leaving
  // the root unended and therefore never exported, while its tool children
  // dangled under a parent absent from the trace. An ended parent is valid
  // OTel: children nest under it regardless. Turn duration shows as the
  // trace span (header start → last child end).
  s.turn = tracer!.startSpan(stableName, {
    kind: SpanKind.INTERNAL,
    attributes: {
      ...attrs,
      // Langfuse trace Input panel: the prompt that opened this turn.
      'langfuse.observation.input': capText(text.slice(0, 2000), PHASE_CONTENT_CAP),
    },
  });
  // The root lives for the WHOLE turn now: gen_ai.invoke_agent.duration is
  // meant to measure the whole invocation (OTel GenAI semconv), and the graph
  // reads "last call -> end" only when the root outlives its children. The old
  // header-root ended here because a sendPrompt promise that never settles
  // skips its finally and would leave the root unended -> never exported; the
  // watchdog below is the guarantee that replaces that workaround.
  s.turnWatchdog = setTimeout(() => {
    const cur = registry.get(sessionId);
    if (cur?.turn) {
      cur.turn.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'turn root watchdog: still open after deadline',
      });
      cur.turn.end();
      cur.turn = undefined;
      cur.turnWatchdog = undefined;
    }
  }, TURN_ROOT_WATCHDOG_MS);
  // A new turn supersedes leftover tool entries from an abandoned turn.
  for (const orphan of s.tools.values()) {
    orphan.end();
  }
  s.tools.clear();
  // First iteration of this turn opens now; later ones open after each
  // terminal tool_call_update (see otelSessionUpdate).
  s.model = modelId;
  closeChat(s);
  s.chatCount = 0;
  s.turnText = undefined;
  openChat(s, sessionId);
}

export function otelTurnEnd(sessionId: string, failed: boolean): void {
  const s = registry.get(sessionId);
  if (!s || !s.turn) {
    return;
  }
  if (s.turnWatchdog) {
    clearTimeout(s.turnWatchdog);
    s.turnWatchdog = undefined;
  }
  if (failed) {
    s.turn.setStatus({ code: SpanStatusCode.ERROR, message: 'prompt turn failed' });
  }
  // Root Output panel: the whole turn's streamed text (raw).
  if (s.turnText) {
    s.turn.setAttribute('langfuse.observation.output', capText(s.turnText, CHAT_OUTPUT_CAP));
    s.turnText = undefined;
  }
  // A compaction that never saw its completion frame (client died mid-notice)
  // would leave an unended span that never exports; close it stats-only.
  if (pendingCompactions.has(sessionId)) {
    otelCompactionEnd(sessionId, { extraAttrs: { 'compact.summary': 'missing' } });
  }
  closeChat(s);
  s.turn.end();
  s.turn = undefined;
}

/**
 * Serialize a value for a Langfuse-mapped content attribute.
 *
 * Langfuse reads observation Input/Output from `langfuse.observation.input`
 * / `.output` (JSON strings) and tool spans from `gen_ai.tool.call.arguments`
 * / `.result` (langfuse.com/integrations/native/opentelemetry.md). Caps keep
 * one huge tool result (e.g. an Edit file body) from bloating every OTLP
 * payload; the marker makes truncation visible in the viewer.
 */
function capJson(value: unknown, max: number): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? 'null';
  } catch {
    text = String(value);
  }
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…(truncated ${text.length - max} chars)`;
}

/** Raw-text cap for Langfuse Input/Output panels: plain text goes in as-is.
 *  JSON-encoding a plain string makes the viewer show escape quotes, and an
 *  empty string renders as "undefined" in the preview — never send either. */
function capIo(value: unknown, max: number): string {
  // Plain strings go in raw (JSON-encoding them shows escape quotes in the
  // viewer); structured values keep the single JSON encoding.
  return typeof value === 'string' ? capText(value, max) : capJson(value, max);
}

function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…(truncated ${text.length - max} chars)`;
}

const TOOL_CONTENT_CAP = 4096;
/**
 * Deadline for the live turn root: whatever happens (sendPrompt promise that
 * never settles, lost turn-end event), the root is force-ended this long after
 * turn start so it still exports. Children export independently, so a truncated
 * root only shortens the trace-duration metric, it never orphans spans.
 */
const TURN_ROOT_WATCHDOG_MS = 30 * 60 * 1000;
const PHASE_CONTENT_CAP = 16384;

export function otelToolStart(sessionId: string, toolCallId: string, title: string, rawInput?: unknown): void {
  const s = registry.get(sessionId);
  if (!s || !toolCallId || s.tools.has(toolCallId)) {
    // A repeated tool_call for an open id must not orphan the span already running.
    return;
  }
  const attrs: Record<string, string> = {
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.name': title,
    'gen_ai.tool.call.id': toolCallId,
    'acp.session_id': sessionId,
    'langfuse.session.id': sessionId,
    ...clientAttrs(),
  };
  if (rawInput !== undefined) {
    // Opt-in content discipline (gen_ai conventions): preview only, not the body.
    attrs['gen_ai.tool.input_preview'] = JSON.stringify(rawInput).slice(0, 200);
    // Langfuse-mapped tool INPUT (shown as the observation's Input panel).
    attrs['gen_ai.tool.call.arguments'] = capJson(rawInput, TOOL_CONTENT_CAP);
  } else if (title) {
    // Some adapters (Bash via claude-code-acp) send no rawInput; the title
    // carries the command, which is the meaningful input for the panel.
    attrs['gen_ai.tool.call.arguments'] = capText(title, TOOL_CONTENT_CAP);
  }
  // Tool calls always arrive during an open turn; without one there is no
  // tree to attach to, so skip rather than mint a rootless trace.
  if (!s.turn) {
    return;
  }
  s.tools.set(toolCallId, startChild(s.turn, `execute_tool ${title}`, attrs));
}

export function otelToolEnd(sessionId: string, toolCallId: string, failed: boolean, rawOutput?: unknown): void {
  const s = registry.get(sessionId);
  if (!s) {
    return;
  }
  const span = s.tools.get(toolCallId);
  if (!span) {
    return;
  }
  s.tools.delete(toolCallId);
  if (failed) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'tool failed' });
  }
  if (rawOutput !== undefined) {
    // Same opt-in content discipline as the input preview — preview only,
    // capped, never the whole body.
    span.setAttributes({
      'gen_ai.tool.output_preview': JSON.stringify(rawOutput).slice(0, 200),
      // Langfuse-mapped tool OUTPUT (shown as the observation's Output panel).
      // langfuse.observation.output is the primary mapping key; the
      // gen_ai.tool.call.result alias covers the GenAI-semconv path.
      'langfuse.observation.output': capJson(rawOutput, TOOL_CONTENT_CAP),
      'gen_ai.tool.call.result': capJson(rawOutput, TOOL_CONTENT_CAP),
    });
  }
  span.end();
}

/**
 * Phase span under the current turn (session span when no turn is open) —
 * for extension-internal work that is not part of the ACP tool stream, e.g.
 * memory recall / skill injection. Returns undefined when tracing is off or
 * the session is unknown, so callers can instrument unconditionally.
 */
export function otelPhaseStart(
  sessionId: string,
  name: string,
  attrs: Record<string, string>,
): Span | undefined {
  if (!ensureInit()) return undefined;
  const s = registry.get(sessionId);
  // Phase spans only make sense inside an open turn (recall happens during
  // prompt construction, after turn start); without a turn there is no tree
  // to attach to, so skip rather than mint a nameless rootless trace.
  if (!s?.turn) return undefined;
  // memory.recall 是纯检索步骤（只查数据不改状态）→ Langfuse retriever 型
  // （docs "Available Types"）。收在这里而不是调用点：单一来源，测试直接覆盖。
  const phaseAttrs: Record<string, string> =
    name === 'memory.recall' && !('langfuse.observation.type' in attrs)
      ? { ...attrs, 'langfuse.observation.type': 'retriever' }
      : attrs;
  return startChild(s.turn, name, { 'langfuse.session.id': sessionId, ...clientAttrs(), ...phaseAttrs });
}

/**
 * End a phase span from `otelPhaseStart`. `attrs` are applied before end;
 * `failed` marks the span ERROR (first-red-span layer attribution).
 * `io` populates the Langfuse-mapped Input/Output panels
 * (`langfuse.observation.input` / `.output`, JSON strings).
 */
export function otelPhaseEnd(
  span: Span | undefined,
  failed: boolean,
  attrs?: Record<string, string>,
  io?: { input?: unknown; output?: unknown },
): void {
  if (!span) return;
  if (io) {
    const content: Record<string, string> = {};
    if (io.input !== undefined) content['langfuse.observation.input'] = capIo(io.input, PHASE_CONTENT_CAP);
    if (io.output !== undefined) content['langfuse.observation.output'] = capIo(io.output, PHASE_CONTENT_CAP);
    if (Object.keys(content).length > 0) span.setAttributes(content);
  }
  if (attrs) span.setAttributes(attrs);
  if (failed) span.setStatus({ code: SpanStatusCode.ERROR, message: 'phase failed' });
  span.end();
}

/** The fields of an ACP session/update this module reads. */
export interface OtelToolUpdate {
  sessionUpdate?: string;
  toolCallId?: string;
  title?: string | null;
  status?: string | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  /** ACP content blocks — many tools report results here, not in rawOutput. */
  content?: unknown;
  /**
   * ACP _meta passthrough. The compaction lifecycle is identified by
   * `_meta.contextCompaction`; adapters attach trigger/token/summary stats
   * alongside it (see otelCompactionStart/End).
   */
  _meta?: {
    contextCompaction?: boolean;
    compactTrigger?: string;
    compactPreTokens?: number;
    compactPostTokens?: number;
    compactSummary?: string;
  };
}

/**
 * Route one ACP session/update to the tool spans.
 *
 * ACP reports a tool call as `tool_call` (created) followed by any number of
 * `tool_call_update`s; its status is `pending | in_progress | completed | failed`
 * (ToolCallStatus in @agentclientprotocol/sdk). Only the two terminal statuses end
 * the span — an `in_progress` update is not the end of the tool — and a
 * `tool_call` that already arrives terminal opens and closes its span at once.
 */
/**
 * Compaction lifecycle as graph nodes: one 'compact' span per compaction
 * (manual /compact or engine auto-compact), started on the compaction signal
 * and ended at completion with the post-compaction summary as
 * observation.output — the evaluable artifact (pre-compact stats live in the
 * span attributes + Input panel). pendingCompactions tracks the open compaction
 * per session; otelTurnEnd force-closes leftovers so a span is never left
 * unended (an unended span never exports).
 */
const pendingCompactions = new Map<string, { span: Span | undefined; statsText: string }>();

function compactionStatsText(stats: Record<string, string> | undefined): string {
  if (!stats || Object.keys(stats).length === 0) return '';
  return Object.entries(stats)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
}

function compactionStatsFromMeta(
  meta: NonNullable<OtelToolUpdate['_meta']>,
): Record<string, string> {
  const stats: Record<string, string> = {};
  if (meta.compactTrigger) stats['compact.trigger'] = meta.compactTrigger;
  if (meta.compactPreTokens !== undefined) stats['compact.pre_tokens'] = String(meta.compactPreTokens);
  if (meta.compactPostTokens !== undefined) stats['compact.post_tokens'] = String(meta.compactPostTokens);
  return stats;
}

export function otelCompactionStart(sessionId: string, stats?: Record<string, string>): void {
  if (pendingCompactions.has(sessionId)) return;
  const span = otelPhaseStart(sessionId, 'compact', {
    'langfuse.observation.type': 'span',
    ...(stats ?? {}),
  });
  pendingCompactions.set(sessionId, { span, statsText: compactionStatsText(stats) });
}

export function otelCompactionEnd(
  sessionId: string,
  opts?: { summaryText?: string; failed?: boolean; extraAttrs?: Record<string, string> },
): void {
  const pending = pendingCompactions.get(sessionId);
  pendingCompactions.delete(sessionId);
  // Stray completion without a start signal (agents whose compaction surfaces
  // no start frame): mint a self-contained span so the node still shows up.
  const span =
    pending?.span ??
    otelPhaseStart(sessionId, 'compact', {
      'langfuse.observation.type': 'span',
      ...(opts?.extraAttrs ?? {}),
    });
  otelPhaseEnd(span, !!opts?.failed, opts?.extraAttrs, {
    input: pending?.statsText || undefined,
    output: opts?.summaryText,
  });
}

export function otelSessionUpdate(sessionId: string, update: OtelToolUpdate | undefined): void {
  if (!update || !tracer) {
    return;
  }
  const id = update.toolCallId ?? '';
  // Compaction lifecycle (_meta.contextCompaction): the compact tool_call is
  // NOT a tool span — it is its own graph node. Routing here gives every
  // adapter that tags its compact call (claude-code-acp, kiro, pi) the node
  // without touching the tool-span logic below.
  const cmeta = update._meta;
  if (cmeta?.contextCompaction) {
    if (update.sessionUpdate === 'tool_call' || update.status === 'in_progress') {
      otelCompactionStart(sessionId, compactionStatsFromMeta(cmeta));
    } else if (update.status === 'completed') {
      otelCompactionEnd(sessionId, { summaryText: cmeta.compactSummary });
    } else if (update.status === 'failed') {
      otelCompactionEnd(sessionId, { failed: true });
    }
    return;
  }
  if (update.sessionUpdate === 'tool_call') {
    // The iteration ended where the tool dispatch begins.
    const s = registry.get(sessionId);
    if (s) {
      closeChat(s);
    }
    otelToolStart(sessionId, id, update.title || 'tool', update.rawInput);
  } else if (update.sessionUpdate !== 'tool_call_update') {
    return;
  }
  if (update.status === 'completed' || update.status === 'failed') {
    // Many tools report results in ACP content blocks, not rawOutput.
    otelToolEnd(sessionId, id, update.status === 'failed', update.rawOutput ?? update.content);
    // The model thinks again for the next iteration.
    const s = registry.get(sessionId);
    if (s?.turn) {
      openChat(s, sessionId);
    }
  }
}

export function otelSessionEnd(sessionId: string): void {
  const s = registry.get(sessionId);
  if (!s) {
    return;
  }
  registry.delete(sessionId);
  if (s.turnWatchdog) {
    clearTimeout(s.turnWatchdog);
    s.turnWatchdog = undefined;
  }
  closeChat(s);
  for (const open of s.tools.values()) {
    open.end();
  }
  if (s.turn) {
    s.turn.end();
  }
}

/**
 * End every open span and flush, waiting at most `timeoutMs` so an unreachable
 * collector cannot hold up extension-host shutdown.
 */
export async function otelShutdown(timeoutMs = 1000): Promise<void> {
  for (const sessionId of [...registry.keys()]) {
    otelSessionEnd(sessionId);
  }
  const current = provider;
  provider = undefined;
  tracer = undefined;
  if (!current) {
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    current.shutdown().catch((err: unknown) => log(`[otel] shutdown failed: ${err}`)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timer) {
    clearTimeout(timer);
  }
}
