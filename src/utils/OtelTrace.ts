/**
 * OpenTelemetry span tracing for the ACP session flow. No-op unless an OTLP/HTTP
 * traces endpoint is configured: the `acp.otel.endpoint` setting (the undeclared
 * `acp-client.otelEndpoint` key from the first version is still honoured), else
 * the `OTEL_TRACES_ENDPOINT` environment variable — e.g.
 * http://localhost:4318/v1/traces for otel-desktop-viewer / Jaeger.
 *
 * Span shapes:
 *   acp.session                 one per ACP session (ends when the session closes)
 *   invoke_agent                one per session/prompt round-trip — its own trace root.
 *                               A composer dictation that belongs to the next send
 *                               opens this root early, so voice, ASR, and the chat
 *                               turn share one trace.
 *     ├─ dictate-prompt         one composer dictation take
 *     │   ├─ receive-audio      microphone capture for the take
 *     │   ├─ transcribe-audio   live partials and the final decode (asr-gateway joins)
 *     │   └─ correct-transcript optional LLM corrector generation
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
// Same import ConnectionManager already uses for its own version attribute:
// resolveJsonModule is on, so the manifest is type-checked and webpack inlines
// it exactly as it did the require() this replaced.
import { version as extensionVersion } from '../../package.json';
import { log } from '../utils/Logger';
import * as vscode from 'vscode';

let provider: BasicTracerProvider | undefined;
let tracer: Tracer | undefined;

/** Per-extension-host client instance id (stable across sessions). */
const CLIENT_ID = randomUUID().slice(0, 8);

let otelUserId = 'zaedinzeng';

/** Langfuse user stamped on vscode-acp spans and forwarded as `x-user-id`. */
export function currentOtelUserId(): string {
  return otelUserId;
}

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

const EMITTER_VERSION = String(extensionVersion ?? '0');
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
    if (!line || line.startsWith('#')) {continue;}
    const eq = line.indexOf('=');
    if (eq <= 0) {continue;}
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
  resetDictation();
  install(exporter);
}

interface SessionTrace {
  turn?: Span;
  tools: Map<string, Span>;
  agentName?: string;
  /** Model of the open turn (otelTurnStart), for the per-iteration chat spans. */
  model?: string;
  /** True when the open chat span already carries a concrete model name. */
  chatNamed?: boolean;
  /** Sampling / picker parameters stamped onto chat generations. */
  modelParameters?: Record<string, string | number | boolean>;
  /**
   * Turn-total ACP usage. Cursor/Grok reports one aggregate for the whole
   * prompt, so it is stamped onto the last chat generation only.
   */
  turnUsage?: LangfuseUsageDetails;
  turnUsageRaw?: AcpTurnUsage;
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
  /** User prompt that opened this turn, for generation Input panels. */
  promptText?: string;
  /** Role-labeled messages accumulated across this turn's generations. */
  chatMessages: Array<{ role: string; content: string }>;
}
const registry = new Map<string, SessionTrace>();

/** Langfuse Users page grouping key; overridable via `acp.otel.userId`. */

type SpanAttr = string | number | boolean | string[];

function startChild(parent: Span, name: string, attrs: Record<string, SpanAttr>): Span {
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
  s.chatNamed = Boolean(s.model);
  s.chat = startChild(s.turn, 'chat', {
    'gen_ai.operation.name': 'chat',
    'langfuse.observation.type': 'generation',
    ...(s.model
      ? {
          'gen_ai.request.model': s.model,
          'langfuse.observation.model.name': s.model,
        }
      : {}),
    ...modelParameterAttrs(s.modelParameters),
    'acp.iteration': String(s.chatCount),
    'langfuse.session.id': sessionId,
    'gen_ai.conversation.id': sessionId,
    // ACP clients do not see the true model payload. Stamp the turn's
    // role-labeled messages so the generation Input panel is readable.
    'langfuse.observation.input': JSON.stringify(s.chatMessages),
    ...clientAttrs(),
  });
}

function modelParameterAttrs(
  parameters: Record<string, string | number | boolean> | undefined,
): Record<string, SpanAttr> {
  if (!parameters || Object.keys(parameters).length === 0) {
    return {};
  }
  const attrs: Record<string, SpanAttr> = {
    'langfuse.observation.model.parameters': JSON.stringify(parameters),
  };
  if (parameters.temperature !== undefined) {
    attrs['gen_ai.request.temperature'] = parameters.temperature;
  }
  if (parameters.max_tokens !== undefined) {
    attrs['gen_ai.request.max_tokens'] = parameters.max_tokens;
  }
  if (parameters.top_p !== undefined) {
    attrs['gen_ai.request.top_p'] = parameters.top_p;
  }
  if (parameters.stream !== undefined) {
    attrs['gen_ai.request.stream'] = parameters.stream;
  }
  if (typeof parameters.reasoning_effort === 'string' && parameters.reasoning_effort) {
    attrs['gen_ai.request.reasoning.level'] = parameters.reasoning_effort;
  }
  if (parameters.fast !== undefined) {
    attrs['acp.fast'] = parameters.fast;
  }
  return attrs;
}

/** Inclusive ACP PromptUsage counts from Cursor/Grok. */
export interface AcpTurnUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  modelCalls?: number;
  modelId?: string;
}

/** Exclusive Langfuse usage buckets. */
export interface LangfuseUsageDetails {
  input: number;
  output: number;
  total: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  reasoning_tokens?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readTokenCount(source: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    if (!(key in source) || source[key] === undefined || source[key] === null) {
      continue;
    }
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
      throw new Error(`ACP usage field ${key} is not a non-negative integer`);
    }
    return value;
  }
  return undefined;
}

function modelIdFromUsage(source: Record<string, unknown>): string | undefined {
  if (typeof source.modelId === 'string' && source.modelId.trim()) {
    return source.modelId.trim();
  }
  const modelUsage = asRecord(source.modelUsage);
  if (!modelUsage) {
    return undefined;
  }
  const ids = Object.keys(modelUsage).filter((id) => id);
  const concrete = ids.filter((id) => id !== 'default');
  if (concrete.length === 1) {
    return concrete[0];
  }
  if (concrete.length === 0 && ids.length === 1) {
    return ids[0];
  }
  return undefined;
}

/**
 * Read Cursor/Grok turn usage from prompt `_meta` or `_x.ai` `turn_completed`.
 * ACP `_meta.usage.inputTokens` is the full prompt sum, including cache hits.
 */
export function acpTurnUsageFromPayload(payload: unknown): AcpTurnUsage | undefined {
  const root = asRecord(payload);
  if (!root) {
    return undefined;
  }
  const nested = asRecord(root.usage);
  const nestedHasTokens =
    !!nested &&
    (nested.inputTokens !== undefined ||
      nested.outputTokens !== undefined ||
      nested.input_tokens !== undefined ||
      nested.output_tokens !== undefined);
  const source = nestedHasTokens && nested ? nested : root;
  const inputTokens = readTokenCount(source, ['inputTokens', 'input_tokens']);
  const outputTokens = readTokenCount(source, ['outputTokens', 'output_tokens']);
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
  if (inputTokens === undefined || outputTokens === undefined) {
    throw new Error('ACP usage is missing inputTokens or outputTokens');
  }
  const cachedReadTokens =
    readTokenCount(source, ['cachedReadTokens', 'cacheReadTokens', 'cache_read_input_tokens']) ?? 0;
  const cacheCreationTokens =
    readTokenCount(source, ['cacheCreationTokens', 'cacheWriteTokens', 'cache_creation_input_tokens']) ?? 0;
  const reasoningTokens = readTokenCount(source, ['reasoningTokens', 'reasoning_tokens']) ?? 0;
  const modelCalls = readTokenCount(source, ['modelCalls', 'model_calls']);
  const modelId = modelIdFromUsage(root) ?? modelIdFromUsage(source);
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cacheCreationTokens,
    reasoningTokens,
    ...(modelCalls !== undefined ? { modelCalls } : {}),
    ...(modelId ? { modelId } : {}),
  };
}

/**
 * Convert inclusive ACP counts into Langfuse exclusive buckets.
 * `inputTokens` includes cache reads/writes; `outputTokens` includes reasoning.
 */
export function exclusiveUsageFromAcp(usage: AcpTurnUsage): LangfuseUsageDetails {
  const input = usage.inputTokens - usage.cachedReadTokens - usage.cacheCreationTokens;
  const output = usage.outputTokens - usage.reasoningTokens;
  if (input < 0) {
    throw new Error('ACP cached tokens exceed inputTokens');
  }
  if (output < 0) {
    throw new Error('ACP reasoning tokens exceed outputTokens');
  }
  const details: LangfuseUsageDetails = {
    input,
    output,
    total: input + output + usage.cachedReadTokens + usage.cacheCreationTokens + usage.reasoningTokens,
  };
  if (usage.cachedReadTokens > 0) {
    details.cache_read_input_tokens = usage.cachedReadTokens;
  }
  if (usage.cacheCreationTokens > 0) {
    details.cache_creation_input_tokens = usage.cacheCreationTokens;
  }
  if (usage.reasoningTokens > 0) {
    details.reasoning_tokens = usage.reasoningTokens;
  }
  return details;
}

function stampChatUsage(chat: Span, usage: AcpTurnUsage, details: LangfuseUsageDetails): void {
  chat.setAttribute('langfuse.observation.usage_details', JSON.stringify(details));
  chat.setAttribute('gen_ai.usage.input_tokens', usage.inputTokens);
  chat.setAttribute('gen_ai.usage.output_tokens', usage.outputTokens);
  if (usage.cachedReadTokens > 0) {
    chat.setAttribute('gen_ai.usage.cache_read.input_tokens', usage.cachedReadTokens);
  }
  if (usage.cacheCreationTokens > 0) {
    chat.setAttribute('gen_ai.usage.cache_creation.input_tokens', usage.cacheCreationTokens);
  }
  if (usage.reasoningTokens > 0) {
    chat.setAttribute('gen_ai.usage.reasoning.output_tokens', usage.reasoningTokens);
  }
  if (usage.modelCalls !== undefined) {
    chat.setAttribute('acp.model_calls', usage.modelCalls);
    chat.setAttribute('langfuse.observation.metadata.acp_model_calls', String(usage.modelCalls));
  }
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
      s.chatMessages.push({ role: 'assistant', content: capText(s.chatText, CHAT_OUTPUT_CAP) });
      s.chatText = undefined;
    }
    s.chat.end();
    s.chat = undefined;
    s.chatNamed = false;
  }
}


/**
 * Backfill the turn's model once it becomes known: the model list arrives
 * asynchronously (SessionManager sets `session.models` after the adapter
 * responds), often after turn start. Future chat spans get it. An open chat
 * that started unnamed is stamped too. An open chat that already has a model
 * keeps that name, because a picker change applies from the next step.
 */
export function otelSetTurnModel(sessionId: string, modelId: string | null | undefined): void {
  const s = registry.get(sessionId);
  const id = modelId?.trim();
  if (!s || !id) {
    return;
  }
  s.model = id;
  // Backfill only an unnamed open chat. A chat that already started keeps the
  // model it began with; the picker change applies from the next step.
  if (s.chat && !s.chatNamed) {
    s.chat.setAttribute('gen_ai.request.model', id);
    s.chat.setAttribute('langfuse.observation.model.name', id);
    s.chatNamed = true;
  }
  s.turn?.setAttribute('acp.model', id);
}

/**
 * Drop the model used by later chat spans. The open chat keeps the model it
 * started with. Used when Auto has not yet reported its model id, so a
 * previous concrete name must not ride along into the next step.
 */
export function otelReleaseTurnModel(sessionId: string): void {
  const s = registry.get(sessionId);
  if (!s) {
    return;
  }
  s.model = undefined;
}

/** Stamp picker / sampling parameters onto the open chat generation. */
export function otelSetTurnModelParameters(
  sessionId: string,
  parameters: Record<string, string | number | boolean> | null | undefined,
): void {
  const s = registry.get(sessionId);
  if (!s) {
    return;
  }
  const cleaned: Record<string, string | number | boolean> = {};
  if (parameters) {
    for (const [key, value] of Object.entries(parameters)) {
      if (value === undefined || value === null || value === '') {
        continue;
      }
      cleaned[key] = value;
    }
  }
  s.modelParameters = Object.keys(cleaned).length > 0 ? cleaned : undefined;
  if (!s.chat || !s.modelParameters) {
    return;
  }
  for (const [key, value] of Object.entries(modelParameterAttrs(s.modelParameters))) {
    s.chat.setAttribute(key, value);
  }
}

/**
 * Record Cursor/Grok turn-total usage. The last chat generation receives it
 * at turn end so a multi-iteration tool loop is billed once.
 */
export function otelSetTurnUsage(sessionId: string, payload: unknown): void {
  const s = registry.get(sessionId);
  if (!s) {
    return;
  }
  const usage = acpTurnUsageFromPayload(payload);
  if (!usage) {
    return;
  }
  if (usage.inputTokens === 0 && usage.outputTokens === 0) {
    return;
  }
  s.turnUsageRaw = usage;
  s.turnUsage = exclusiveUsageFromAcp(usage);
  if (usage.modelId) {
    otelSetTurnModel(sessionId, usage.modelId);
  }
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
  registry.set(sessionId, { tools: new Map(), agentName, chatCount: 0, chatMessages: [] });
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
  const headers: Record<string, string> = {
    traceparent: `00-${sc.traceId}-${sc.spanId}-${flags}`,
    'x-session-id': sessionId,
    'x-user-id': otelUserId,
    baggage: `session.id=${sessionId}`,
  };
  const tracestate = sc.traceState?.serialize()?.trim();
  if (tracestate) {
    headers.tracestate = tracestate;
  }
  return headers;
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
    meta.userId = otelUserId;
    if (propagation.tracestate) {
      meta.tracestate = propagation.tracestate;
    }
    if (propagation.baggage) {
      meta.baggage = propagation.baggage;
    }
  }
  return meta;
}

function turnRootName(s: SessionTrace): string {
  return `invoke_agent ${s.agentName ?? 'agent'}`;
}

function turnRootAttrs(
  sessionId: string,
  s: SessionTrace,
  text: string,
  modelId?: string,
): Record<string, string | string[]> {
  const stableName = turnRootName(s);
  const attrs: Record<string, string | string[]> = {
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.agent.name': s.agentName ?? 'agent',
    'gen_ai.conversation.id': sessionId,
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
  return attrs;
}

function armTurnWatchdog(sessionId: string): void {
  const s = registry.get(sessionId);
  if (!s) {
    return;
  }
  if (s.turnWatchdog) {
    clearTimeout(s.turnWatchdog);
  }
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
}

export function otelTurnStart(
  sessionId: string,
  text: string,
  modelId?: string,
  modelParameters?: Record<string, string | number | boolean>,
): void {
  const s = registry.get(sessionId);
  if (!s || !ensureInit()) {
    return;
  }
  // Flat-table Trace Name: v4 derives nothing for an AGENT-type root on its
  // own, so without this the Traces table shows "—" for every turn trace.
  // Stable operation identity (OTel GenAI semconv: invoke_agent {agent.name};
  // Langfuse: keep dynamic values out of names) — the prompt goes in the
  // Input panel, not in the name.
  const stableName = turnRootName(s);
  const attrs = turnRootAttrs(sessionId, s, text, modelId);
  const pending = pendingVoice.get(sessionId);
  // A dictation that already opened this turn's root keeps that span, so the
  // voice hops and the later chat stay on one trace. The root input becomes
  // the prompt that was actually sent.
  if (pending && !s.turn) {
    if (pending.watchdog) {
      clearTimeout(pending.watchdog);
      pending.watchdog = undefined;
    }
    pendingVoice.delete(sessionId);
    s.turn = pending.root;
    s.turn.setAttributes({
      ...attrs,
      'langfuse.observation.input': capText(text.slice(0, 2000), PHASE_CONTENT_CAP),
    });
  } else {
    // One trace per TURN. The root lives for the whole turn: gen_ai.invoke_agent.duration
    // measures the invocation, and the watchdog ends a root whose sendPrompt never settles.
    s.turn = tracer!.startSpan(stableName, {
      kind: SpanKind.INTERNAL,
      attributes: {
        ...attrs,
        // Langfuse trace Input panel: the prompt that opened this turn.
        'langfuse.observation.input': capText(text.slice(0, 2000), PHASE_CONTENT_CAP),
      },
    });
  }
  armTurnWatchdog(sessionId);
  // A new turn supersedes leftover tool entries from an abandoned turn.
  for (const orphan of s.tools.values()) {
    orphan.end();
  }
  s.tools.clear();
  // First iteration of this turn opens now; later ones open after each
  // terminal tool_call_update (see otelSessionUpdate).
  s.model = modelId?.trim() || undefined;
  s.modelParameters = modelParameters;
  s.turnUsage = undefined;
  s.turnUsageRaw = undefined;
  closeChat(s);
  s.chatCount = 0;
  s.turnText = undefined;
  s.promptText = text;
  s.chatMessages = text ? [{ role: 'user', content: capText(text, PHASE_CONTENT_CAP) }] : [];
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
  // Stamp the turn aggregate onto the last generation before it closes.
  // Earlier chat iterations stay usage-free so Langfuse does not multiply
  // the same ACP totals across the tool loop.
  if (s.chat && s.turnUsage && s.turnUsageRaw) {
    stampChatUsage(s.chat, s.turnUsageRaw, s.turnUsage);
  }
  s.turnUsage = undefined;
  s.turnUsageRaw = undefined;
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
  if (text.length <= max) {return text;}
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
  if (text.length <= max) {return text;}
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

/** Write/todo verbs some agents put in `rawInput.command` instead of a shell command. */
const TOOL_SUB_VERBS = /^(create|strreplace|insert|append|write|edit|delete|remove|complete|add|list|view|update)$/i;

/** Bare titles adapters use for a shell call before the command is known. */
const SHELL_TOOL_TITLES = /^(bash|sh|zsh|shell|terminal|exec_command|shell_command)$/i;

/** Shell command carried on a tool call, including the nested `arguments` shape. */
function shellCommandFromRawInput(rawInput: unknown): string {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return '';
  }
  const ri = rawInput as Record<string, unknown>;
  if (typeof ri.command === 'string' && ri.command.trim()) {
    return ri.command.trim();
  }
  if (Array.isArray(ri.command)) {
    return ri.command.map(String).join(' ').trim();
  }
  if (typeof ri.cmd === 'string' && ri.cmd.trim()) {
    return ri.cmd.trim();
  }
  const args = ri.arguments;
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const nested = args as Record<string, unknown>;
    for (const key of ['cmd', 'command'] as const) {
      const value = nested[key];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
  }
  return '';
}

/** Title is a command line rather than a tool name or a human description. */
function titleLooksLikeShellCommand(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) {
    return false;
  }
  if (/^Running:/i.test(trimmed) || /^`.+`$/.test(trimmed)) {
    return true;
  }
  if (/[|&;<>]/.test(trimmed)) {
    return true;
  }
  const first = trimmed.split(/\s+/)[0] ?? '';
  // Human titles such as "Read File" start with a capital. A command line starts
  // with the program name: "curl -s example", "rtk git status".
  return /\s/.test(trimmed) && /^[a-z0-9_./~-]+$/.test(first);
}

/** Stable tool identity for span names and `gen_ai.tool.name`.
 *  Shell calls are named Bash. The command stays in Input, not in the name. */
export function stableToolName(title: string, rawInput?: unknown): string {
  const trimmed = title.trim() || 'tool';
  const command = shellCommandFromRawInput(rawInput);
  if (command && !TOOL_SUB_VERBS.test(command)) {
    return 'Bash';
  }
  if (SHELL_TOOL_TITLES.test(trimmed) || titleLooksLikeShellCommand(trimmed)) {
    return 'Bash';
  }
  if (/^[A-Za-z0-9_.:-]+$/.test(trimmed)) {
    return trimmed;
  }
  const first = trimmed.split(/\s+/)[0] ?? '';
  return first || 'tool';
}

function isSubagentTool(name: string): boolean {
  return /^(task|agent|dispatch_agent)$/i.test(name) || /subagent/i.test(name);
}

export function otelToolStart(
  sessionId: string,
  toolCallId: string,
  title: string,
  rawInput?: unknown,
  parentToolCallId?: string,
): void {
  const s = registry.get(sessionId);
  if (!s || !toolCallId || s.tools.has(toolCallId)) {
    // A repeated tool_call for an open id must not orphan the span already running.
    return;
  }
  const toolName = stableToolName(title, rawInput);
  const subagent = isSubagentTool(toolName);
  const attrs: Record<string, string | boolean> = {
    'gen_ai.operation.name': subagent ? 'invoke_agent' : 'execute_tool',
    'gen_ai.tool.name': toolName,
    'gen_ai.tool.call.id': toolCallId,
    'acp.session_id': sessionId,
    'langfuse.session.id': sessionId,
    'gen_ai.conversation.id': sessionId,
    'langfuse.observation.type': subagent ? 'agent' : 'tool',
    ...clientAttrs(),
  };
  if (subagent) {
    attrs['gen_ai.agent.name'] = toolName;
    attrs['gen_ai.agent.invocation.root'] = false;
  }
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
  const parent = (parentToolCallId && s.tools.get(parentToolCallId)) || s.turn;
  const spanName = subagent ? `invoke_agent ${toolName}` : `execute_tool ${toolName}`;
  s.tools.set(toolCallId, startChild(parent, spanName, attrs as Record<string, SpanAttr>));
  if (rawInput !== undefined || title) {
    s.chatMessages.push({
      role: 'assistant',
      content: capText(`tool ${toolName}`, PHASE_CONTENT_CAP),
    });
  }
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
  if (!ensureInit()) {return undefined;}
  const s = registry.get(sessionId);
  // Phase spans only make sense inside an open turn (recall happens during
  // prompt construction, after turn start); without a turn there is no tree
  // to attach to, so skip rather than mint a nameless rootless trace.
  if (!s?.turn) {return undefined;}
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
  if (!span) {return;}
  if (io) {
    const content: Record<string, string> = {};
    if (io.input !== undefined) {content['langfuse.observation.input'] = capIo(io.input, PHASE_CONTENT_CAP);}
    if (io.output !== undefined) {content['langfuse.observation.output'] = capIo(io.output, PHASE_CONTENT_CAP);}
    if (Object.keys(content).length > 0) {span.setAttributes(content);}
  }
  if (attrs) {span.setAttributes(attrs);}
  if (failed) {span.setStatus({ code: SpanStatusCode.ERROR, message: 'phase failed' });}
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
  /** Parent tool id when an adapter reports nested/subagent calls. */
  parentToolCallId?: string | null;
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
    parentToolCallId?: string;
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
  if (!stats || Object.keys(stats).length === 0) {return '';}
  return Object.entries(stats)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
}

function compactionStatsFromMeta(
  meta: NonNullable<OtelToolUpdate['_meta']>,
): Record<string, string> {
  const stats: Record<string, string> = {};
  if (meta.compactTrigger) {stats['compact.trigger'] = meta.compactTrigger;}
  if (meta.compactPreTokens !== undefined) {stats['compact.pre_tokens'] = String(meta.compactPreTokens);}
  if (meta.compactPostTokens !== undefined) {stats['compact.post_tokens'] = String(meta.compactPostTokens);}
  return stats;
}

export function otelCompactionStart(sessionId: string, stats?: Record<string, string>): void {
  if (pendingCompactions.has(sessionId)) {return;}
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
    const parentId =
      (typeof update.parentToolCallId === 'string' && update.parentToolCallId) ||
      (typeof update._meta?.parentToolCallId === 'string' && update._meta.parentToolCallId) ||
      undefined;
    otelToolStart(sessionId, id, update.title || 'tool', update.rawInput, parentId);
  } else if (update.sessionUpdate !== 'tool_call_update') {
    return;
  }
  if (update.status === 'completed' || update.status === 'failed') {
    // Many tools report results in ACP content blocks, not rawOutput.
    const toolOutput = update.rawOutput ?? update.content;
    otelToolEnd(sessionId, id, update.status === 'failed', toolOutput);
    const traced = registry.get(sessionId);
    if (traced && toolOutput !== undefined) {
      traced.chatMessages.push({
        role: 'tool',
        content: capText(typeof toolOutput === 'string' ? toolOutput : JSON.stringify(toolOutput), TOOL_CONTENT_CAP),
      });
    }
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
  endPendingVoice(sessionId, 'session ended before the dictated prompt was sent');
}

const DICTATION_WATCHDOG_MS = 10 * 60 * 1000;

interface DictationTrace {
  id: number;
  /** `dictate-prompt` span. A child of the pending turn root when the take joins a session. */
  root: Span;
  /** True when `root` is nested under the turn that the next send will continue. */
  joined: boolean;
  receive?: Span;
  stt?: Span;
  corrector?: Span;
  sessionId: string | null;
  watchdog?: ReturnType<typeof setTimeout>;
  audioRef: Record<string, unknown>;
}

let dictation: DictationTrace | undefined;
let dictationSeq = 0;

interface PendingVoiceTurn {
  sessionId: string;
  root: Span;
  watchdog?: ReturnType<typeof setTimeout>;
  lastTranscript?: string;
}

/** Turn roots opened by dictation and waiting for the matching send. */
const pendingVoice = new Map<string, PendingVoiceTurn>();

function endPendingVoice(sessionId: string, reason: string): void {
  const pending = pendingVoice.get(sessionId);
  if (!pending) {
    return;
  }
  if (pending.watchdog) {
    clearTimeout(pending.watchdog);
    pending.watchdog = undefined;
  }
  pendingVoice.delete(sessionId);
  if (pending.lastTranscript) {
    pending.root.setAttribute('langfuse.observation.output', transcriptOutput(pending.lastTranscript));
  } else {
    pending.root.setAttribute('langfuse.observation.output', capText(reason, PHASE_CONTENT_CAP));
  }
  pending.root.setStatus({ code: SpanStatusCode.ERROR, message: reason });
  pending.root.end();
}

function resetDictation(): void {
  if (dictation) {
    if (dictation.watchdog) {
      clearTimeout(dictation.watchdog);
    }
    dictation.stt?.end();
    dictation.corrector?.end();
    dictation.receive?.end();
    dictation.root.end();
    dictation = undefined;
  }
  for (const sessionId of [...pendingVoice.keys()]) {
    endPendingVoice(sessionId, 'dictation reset');
  }
}

/**
 * Open the turn root that a later send will continue. Dictation starts before
 * `otelTurnStart`, and a span cannot change trace id, so the chat turn adopts
 * this root instead of starting a second trace.
 */
function ensurePendingVoice(sessionId: string, audioRef: Record<string, unknown>): PendingVoiceTurn | undefined {
  const existing = pendingVoice.get(sessionId);
  if (existing) {
    return existing;
  }
  const s = registry.get(sessionId);
  if (!s || !tracer) {
    return undefined;
  }
  const stableName = turnRootName(s);
  const root = tracer.startSpan(stableName, {
    kind: SpanKind.INTERNAL,
    attributes: {
      ...turnRootAttrs(sessionId, s, ''),
      'langfuse.observation.input': audioRefJson(audioRef),
      'langfuse.trace.tags': ['client:vscode-acp', `agent:${s.agentName ?? 'unknown'}`, 'feature:dictation'],
    },
  });
  const pending: PendingVoiceTurn = { sessionId, root };
  pending.watchdog = setTimeout(() => {
    if (pendingVoice.get(sessionId)?.root === root) {
      if (dictation?.sessionId === sessionId) {
        otelDictationEnd(dictation.id, {
          failed: true,
          reason: 'dictation watchdog: still open after deadline',
        });
      }
      endPendingVoice(sessionId, 'dictated prompt was not sent');
    }
  }, TURN_ROOT_WATCHDOG_MS);
  pendingVoice.set(sessionId, pending);
  return pending;
}

function readOtelUserId(): void {
  otelUserId =
    vscode.workspace.getConfiguration('acp').get<string>('otel.userId')?.trim() || 'zaedinzeng';
}

function dictationAttrs(sessionId: string | null): Record<string, string | string[]> {
  return {
    ...clientAttrs(),
    'langfuse.trace.tags': ['client:vscode-acp', 'feature:dictation'],
    ...(sessionId
      ? {
          'langfuse.session.id': sessionId,
          'acp.session_id': sessionId,
          'gen_ai.conversation.id': sessionId,
        }
      : {}),
  };
}

function currentDictation(id: number): DictationTrace | undefined {
  return dictation?.id === id ? dictation : undefined;
}

function spanPropagation(span: Span, sessionId: string | null): Record<string, string> {
  const sc = span.spanContext();
  if (!sc?.traceId || !sc?.spanId) {
    return {};
  }
  const flags = (sc.traceFlags & 1) === 1 ? '01' : '00';
  const headers: Record<string, string> = {
    traceparent: `00-${sc.traceId}-${sc.spanId}-${flags}`,
    'x-user-id': otelUserId,
  };
  if (sessionId) {
    headers['x-session-id'] = sessionId;
  }
  return headers;
}

function audioRefJson(ref: Record<string, unknown>): string {
  return capJson(ref, PHASE_CONTENT_CAP);
}

function transcriptOutput(text: string | undefined): string {
  const value = (text ?? '').trim();
  return value ? capText(value, PHASE_CONTENT_CAP) : '(empty)';
}

/**
 * Open one dictation take. When the ACP session is already tracing, the take
 * nests under the turn root that the next send continues. A take with no
 * session stays its own `dictate-prompt` trace. A new take supersedes any
 * take still open.
 */
export function otelDictationStart(opts: {
  sessionId: string | null;
  sampleRate?: number;
  retry?: boolean;
}): number | undefined {
  readOtelUserId();
  if (!ensureInit()) {
    return undefined;
  }
  if (dictation) {
    otelDictationEnd(dictation.id, { failed: true, reason: 'superseded' });
  }
  const id = ++dictationSeq;
  const sessionId = opts.sessionId;
  const audioRef: Record<string, unknown> = {
    format: 'wav',
    sample_rate: opts.sampleRate ?? 16000,
    input_type: 'voice',
    retry: Boolean(opts.retry),
  };
  const stableName = 'dictate-prompt';
  const pending = sessionId ? ensurePendingVoice(sessionId, audioRef) : undefined;
  const takeAttrs: Record<string, SpanAttr> = {
    'langfuse.observation.type': 'span',
    'langfuse.observation.input': audioRefJson(audioRef),
    ...dictationAttrs(sessionId),
  };
  const root = pending
    ? startChild(pending.root, stableName, takeAttrs)
    : tracer!.startSpan(stableName, {
        kind: SpanKind.INTERNAL,
        attributes: {
          ...takeAttrs,
          'langfuse.trace.name': stableName,
        },
      });
  const receive = opts.retry
    ? undefined
    : startChild(root, 'receive-audio', {
        'langfuse.observation.type': 'span',
        'langfuse.observation.input': audioRefJson(audioRef),
        ...dictationAttrs(sessionId),
      });
  dictation = { id, root, joined: Boolean(pending), receive, sessionId, audioRef };
  dictation.watchdog = setTimeout(() => {
    if (dictation?.id === id) {
      otelDictationEnd(id, {
        failed: true,
        reason: 'dictation watchdog: still open after deadline',
      });
    }
  }, DICTATION_WATCHDOG_MS);
  return id;
}

/** Finish the capture span with WAV metadata. Raw audio is never stored. */
export function otelDictationReceiveEnd(
  id: number,
  info: {
    bytes?: number;
    durationSec?: number;
    sampleRate?: number;
    channels?: number;
    failed?: boolean;
    reason?: string;
  },
): void {
  const d = currentDictation(id);
  if (!d?.receive) {
    return;
  }
  const audioRef = {
    ...d.audioRef,
    ...(info.bytes !== undefined ? { bytes: info.bytes } : {}),
    ...(info.durationSec !== undefined ? { duration_sec: info.durationSec } : {}),
    ...(info.sampleRate !== undefined ? { sample_rate: info.sampleRate } : {}),
    ...(info.channels !== undefined ? { channels: info.channels } : {}),
  };
  d.audioRef = audioRef;
  d.root.setAttribute('langfuse.observation.input', audioRefJson(audioRef));
  d.receive.setAttributes({
    'langfuse.observation.output': audioRefJson(audioRef),
    ...(info.bytes !== undefined ? { 'audio.bytes': String(info.bytes) } : {}),
    ...(info.durationSec !== undefined ? { 'audio.duration_sec': String(info.durationSec) } : {}),
  });
  if (info.failed) {
    d.receive.setStatus({
      code: SpanStatusCode.ERROR,
      message: info.reason ?? 'receive-audio failed',
    });
  }
  d.receive.end();
  d.receive = undefined;
}

/** Open one STT hop. Live partials and the final decode share this name. */
export function otelDictationSttStart(
  id: number,
  opts: { isFinal: boolean; audioBytes: number; sampleRate?: number; durationSec?: number },
): void {
  const d = currentDictation(id);
  if (!d) {
    return;
  }
  if (d.stt) {
    d.stt.end();
    d.stt = undefined;
  }
  const input = {
    format: 'wav',
    bytes: opts.audioBytes,
    sample_rate: opts.sampleRate ?? d.audioRef.sample_rate,
    ...(opts.durationSec !== undefined ? { duration_sec: opts.durationSec } : {}),
    is_final: opts.isFinal,
  };
  d.stt = startChild(d.root, 'transcribe-audio', {
    'langfuse.observation.type': 'generation',
    'gen_ai.operation.name': 'transcribe',
    'langfuse.observation.input': audioRefJson(input),
    'stt.is_final': String(opts.isFinal),
    ...dictationAttrs(d.sessionId),
  });
}

export function otelDictationSttEnd(
  id: number,
  opts: { text?: string; failed?: boolean; reason?: string; minConf?: number; model?: string },
): void {
  const d = currentDictation(id);
  if (!d?.stt) {
    return;
  }
  const model = opts.model?.trim();
  if (!opts.failed && !model) {
    throw new Error('transcribe-audio needs the ASR engine that ran');
  }
  if (opts.model !== undefined && !model) {
    throw new Error('transcribe-audio model is empty');
  }
  if (model) {
    const provider = model.includes(':') ? model.slice(0, model.indexOf(':')) : model;
    d.stt.setAttribute('gen_ai.provider.name', provider);
    d.stt.setAttribute('gen_ai.request.model', model);
    d.stt.setAttribute('gen_ai.response.model', model);
    d.stt.setAttribute('langfuse.observation.model.name', model);
  }
  d.stt.setAttribute('langfuse.observation.output', transcriptOutput(opts.text));
  if (opts.minConf !== undefined) {
    d.stt.setAttribute('stt.min_confidence', String(opts.minConf));
  }
  if (opts.failed) {
    d.stt.setStatus({
      code: SpanStatusCode.ERROR,
      message: opts.reason ?? 'transcribe-audio failed',
    });
    if (opts.reason) {
      d.stt.setAttribute('error.type', opts.reason.slice(0, 120));
    }
  }
  d.stt.end();
  d.stt = undefined;
}

/** Open the optional LLM corrector as a generation under the take. */
export function otelDictationCorrectorStart(
  id: number,
  opts: {
    model: string;
    input: string;
    parameters?: Record<string, string | number | boolean>;
  },
): void {
  const d = currentDictation(id);
  if (!d) {
    return;
  }
  if (d.corrector) {
    d.corrector.end();
    d.corrector = undefined;
  }
  d.corrector = startChild(d.root, 'correct-transcript', {
    'langfuse.observation.type': 'generation',
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': 'openai',
    'gen_ai.request.model': opts.model,
    'langfuse.observation.model.name': opts.model,
    ...modelParameterAttrs(opts.parameters),
    'langfuse.observation.input': capText(opts.input, PHASE_CONTENT_CAP),
    ...dictationAttrs(d.sessionId),
  });
}

export function otelDictationCorrectorEnd(
  id: number,
  opts: {
    output?: string;
    acted?: boolean;
    failed?: boolean;
    reason?: string;
    usage?: { input?: number; output?: number };
  },
): void {
  const d = currentDictation(id);
  if (!d?.corrector) {
    return;
  }
  d.corrector.setAttribute('langfuse.observation.output', transcriptOutput(opts.output));
  if (opts.acted !== undefined) {
    d.corrector.setAttribute('corrector.acted', String(opts.acted));
  }
  if (opts.usage?.input !== undefined) {
    d.corrector.setAttribute('gen_ai.usage.input_tokens', opts.usage.input);
  }
  if (opts.usage?.output !== undefined) {
    d.corrector.setAttribute('gen_ai.usage.output_tokens', opts.usage.output);
  }
  if (opts.failed) {
    d.corrector.setStatus({
      code: SpanStatusCode.ERROR,
      message: opts.reason ?? 'correct-transcript failed',
    });
  }
  d.corrector.end();
  d.corrector = undefined;
}

/**
 * W3C headers for the open dictation hop. STT and the corrector send these
 * so asr-gateway and the proxy join the take instead of opening orphan traces.
 */
export function otelDictationPropagation(id?: number): Record<string, string> {
  const d = id === undefined ? dictation : currentDictation(id);
  if (!d) {
    return {};
  }
  const span = d.stt ?? d.corrector ?? d.root;
  return spanPropagation(span, d.sessionId);
}

/** End the take. Idempotent for a stale id after a newer take started. */
export function otelDictationEnd(
  id: number,
  opts?: { output?: string; failed?: boolean; reason?: string },
): void {
  const d = currentDictation(id);
  if (!d) {
    return;
  }
  if (d.watchdog) {
    clearTimeout(d.watchdog);
    d.watchdog = undefined;
  }
  if (d.stt) {
    d.stt.setStatus({
      code: SpanStatusCode.ERROR,
      message: opts?.reason ?? 'dictation ended with transcribe-audio still open',
    });
    d.stt.end();
    d.stt = undefined;
  }
  if (d.corrector) {
    d.corrector.setStatus({
      code: SpanStatusCode.ERROR,
      message: opts?.reason ?? 'dictation ended with correct-transcript still open',
    });
    d.corrector.end();
    d.corrector = undefined;
  }
  if (d.receive) {
    d.receive.setStatus({
      code: SpanStatusCode.ERROR,
      message: opts?.reason ?? 'dictation ended with receive-audio still open',
    });
    d.receive.end();
    d.receive = undefined;
  }
  if (opts?.output !== undefined) {
    d.root.setAttribute('langfuse.observation.output', transcriptOutput(opts.output));
  } else if (opts?.reason) {
    d.root.setAttribute('langfuse.observation.output', capText(opts.reason, PHASE_CONTENT_CAP));
  }
  if (opts?.failed) {
    d.root.setStatus({
      code: SpanStatusCode.ERROR,
      message: opts.reason ?? 'dictation failed',
    });
  }
  d.root.end();
  if (d.joined && d.sessionId && !opts?.failed && opts?.output !== undefined) {
    const pending = pendingVoice.get(d.sessionId);
    if (pending) {
      pending.lastTranscript = opts.output;
    }
  }
  dictation = undefined;
}

/**
 * End every open span and flush, waiting at most `timeoutMs` so an unreachable
 * collector cannot hold up extension-host shutdown.
 */
export async function otelShutdown(timeoutMs = 1000): Promise<void> {
  if (dictation) {
    otelDictationEnd(dictation.id, { failed: true, reason: 'otel shutdown' });
  }
  for (const sessionId of [...pendingVoice.keys()]) {
    endPendingVoice(sessionId, 'otel shutdown');
  }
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
