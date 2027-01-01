import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { version as manifestVersion } from '../../package.json';
import { isReplaySessionUpdate, SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import {
  initOtelForTesting,
  otelSessionEnd,
  otelSessionStart,
  otelShutdown,
  otelToolEnd,
  otelToolStart,
  otelTurnEnd,
  otelTurnStart,
  otelTurnContext,
  otelTurnPropagation,
  otelPhaseStart,
  otelPhaseEnd,
  otelSetTurnModel,
  otelSetTurnModelParameters,
  otelSetTurnUsage,
  acpTurnUsageFromPayload,
  exclusiveUsageFromAcp,
  parseLangfuseEnvFile,
  buildLangfuseTarget,
  otelDictationStart,
  otelDictationReceiveEnd,
  otelDictationSttStart,
  otelDictationSttEnd,
  otelDictationCorrectorStart,
  otelDictationCorrectorEnd,
  otelDictationPropagation,
  otelDictationEnd,
} from '../utils/OtelTrace';

/**
 * ACP tool calls become execute_tool spans.
 *
 * The first version listened for a `tool_update` notification, which ACP does not
 * have: a tool call is `tool_call` followed by `tool_call_update`s, with status
 * `pending | in_progress | completed | failed`. So no tool span ever ended on its own
 * — each was closed, without status or output, when the next turn started. These tests
 * drive the real session/update choke point (SessionUpdateHandler) with ACP-shaped
 * frames and read what the exporter received.
 */

function frame(sessionId: string, update: Record<string, unknown>): never {
  return { sessionId, update } as never;
}

function replayFrame(
  sessionId: string,
  update: Record<string, unknown>,
  meta: Record<string, unknown> = { isReplay: true, agentTimestampMs: 1 },
): never {
  return { sessionId, update, _meta: meta } as never;
}

suite('OTel: ACP tool calls become execute_tool spans', () => {
  let exporter: InMemorySpanExporter;
  let handler: SessionUpdateHandler;

  setup(() => {
    exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    handler = new SessionUpdateHandler();
    otelSessionStart('s1', 'Codex CLI', '/workspace/app');
    otelTurnStart('s1', 'fix the build', 'gpt-5');
  });

  teardown(async () => {
    await otelShutdown();
  });

  const finished = (name: string) => exporter.getFinishedSpans().filter((s) => s.name === name);

  test('the span ends on the terminal tool_call_update, not on in_progress', () => {
    handler.handleUpdate(
      frame('s1', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', status: 'pending', rawInput: { path: '/x' } }),
    );
    handler.handleUpdate(frame('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' }));
    assert.strictEqual(finished('execute_tool Read').length, 0, 'in_progress is not the end of the tool');

    handler.handleUpdate(
      frame('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: { ok: 1 } }),
    );
    const [span] = finished('execute_tool Read');
    assert.ok(span, 'completed ends the span');
    assert.strictEqual(span.status.code, SpanStatusCode.UNSET);
    assert.strictEqual(span.attributes['gen_ai.tool.call.id'], 't1');
    assert.strictEqual(span.attributes['gen_ai.tool.output_preview'], '{"ok":1}');
    // Langfuse-mapped tool input/output panels.
    assert.strictEqual(span.attributes['gen_ai.tool.call.arguments'], '{"path":"/x"}');
    assert.strictEqual(span.attributes['gen_ai.tool.call.result'], '{"ok":1}');
  });

  test('a failed tool marks its span ERROR', () => {
    handler.handleUpdate(frame('s1', { sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Bash' }));
    handler.handleUpdate(frame('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' }));
    const [span] = finished('execute_tool Bash');
    assert.ok(span);
    assert.strictEqual(span.status.code, SpanStatusCode.ERROR);
  });

  test('a tool_call that arrives already completed opens and closes its span', () => {
    handler.handleUpdate(
      frame('s1', { sessionUpdate: 'tool_call', toolCallId: 't3', title: 'Grep', status: 'completed' }),
    );
    assert.strictEqual(finished('execute_tool Grep').length, 1);
  });

  test('the tool span is a child of the turn', () => {
    handler.handleUpdate(frame('s1', { sessionUpdate: 'tool_call', toolCallId: 't4', title: 'Edit' }));
    handler.handleUpdate(frame('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't4', status: 'completed' }));
    otelTurnEnd('s1', false);
    const [tool] = finished('execute_tool Edit');
    const [turn] = finished('invoke_agent Codex CLI');
    assert.ok(tool && turn);
    assert.strictEqual(tool.spanContext().traceId, turn.spanContext().traceId);
    assert.strictEqual(tool.parentSpanContext?.spanId, turn.spanContext().spanId);
    // Trace-level grouping attrs on the turn root (Langfuse Sessions/Users).
    const tags = turn.attributes['langfuse.trace.tags'] as unknown;
    assert.ok(Array.isArray(tags) && tags.includes('client:vscode-acp'), 'trace tags present');
    assert.strictEqual(turn.attributes['langfuse.user.id'], 'zaedinzeng');
    assert.strictEqual(turn.attributes['langfuse.session.id'], 's1');
    assert.strictEqual(turn.attributes['gen_ai.agent.name'], 'Codex CLI');
    assert.strictEqual(turn.attributes['gen_ai.conversation.id'], 's1');
    // Flat-table Trace Name: v4 对 AGENT 型 root 不自行派生，缺了它 Traces 表整列 "—"。
    assert.strictEqual(turn.attributes['langfuse.trace.name'], 'invoke_agent Codex CLI');
  });

  test('a repeated tool_call for an open id does not orphan the running span', () => {
    handler.handleUpdate(frame('s1', { sessionUpdate: 'tool_call', toolCallId: 't5', title: 'Write' }));
    // Same id again: replacing the map entry would leave the first span running
    // forever (never ended, never exported).
    handler.handleUpdate(frame('s1', { sessionUpdate: 'tool_call', toolCallId: 't5', title: 'Write again' }));
    handler.handleUpdate(frame('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't5', status: 'completed' }));
    otelSessionEnd('s1');
    assert.strictEqual(finished('execute_tool Write').length, 1, 'the original span is the one that ends');
    assert.strictEqual(finished('execute_tool Write again').length, 0, 'one call, one span');
  });

  test('other session/update kinds are ignored', () => {
    // The turn header ends at turn start (setup), so baseline = whatever the
    // setup already exported; ignored updates must add nothing.
    const before = exporter.getFinishedSpans().map((s) => s.name);
    handler.handleUpdate(frame('s1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }));
    handler.handleUpdate(frame('s1', { sessionUpdate: 'plan', entries: [] }));
    assert.deepStrictEqual(
      exporter.getFinishedSpans().map((s) => s.name),
      before,
    );
  });
});

suite('OTel: the provider stays private to this extension', () => {
  test('tracing never registers the global tracer provider', async () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    otelSessionStart('s9', 'Claude Code', '/workspace/app');
    otelTurnStart('s9', 'probe');
    otelSessionEnd('s9');
    // turn root + the per-iteration chat span closed at session end.
    assert.strictEqual(exporter.getFinishedSpans().length, 2, 'spans still reach our own exporter');
    // If we had registered globally, this second registration would be refused as a
    // duplicate — the extension host's global belongs to whoever else needs it.
    const other = new BasicTracerProvider();
    try {
      assert.strictEqual(trace.setGlobalTracerProvider(other), true);
    } finally {
      trace.disable();
      await otelShutdown();
    }
  });
});

suite('OTel: shutdown flushes what is still open', () => {
  test('otelShutdown ends and exports the open turn span', async () => {
    // InMemorySpanExporter.shutdown() forgets what it holds, so record exports as
    // they happen — the shutdown is exactly what is being tested.
    const exported: string[] = [];
    class RecordingExporter extends InMemorySpanExporter {
      override export(
        spans: Parameters<InMemorySpanExporter['export']>[0],
        done: Parameters<InMemorySpanExporter['export']>[1],
      ): void {
        exported.push(...spans.map((s) => s.name));
        super.export(spans, done);
      }
    }
    initOtelForTesting(new RecordingExporter());
    otelSessionStart('s8', 'Kiro CLI', '/workspace/app');
    otelTurnStart('s8', 'still running');
    await otelShutdown();
    assert.deepStrictEqual(exported.sort(), ['chat', 'invoke_agent Kiro CLI']);
  });
});

suite('OTel: the setting is declared where VS Code reads it', () => {
  test('acp.otel.endpoint lives in contributes.configuration, with no stray top-level block', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));
    assert.strictEqual(manifest.settings, undefined, 'a top-level "settings" key is not a contribution point');
    const prop = manifest.contributes.configuration.properties['acp.otel.endpoint'];
    assert.ok(prop, 'declared');
    assert.strictEqual(prop.type, 'string');
    assert.strictEqual(prop.default, '');
  });
});

suite('OTel: Langfuse target and client attribution', () => {
  test('parseLangfuseEnvFile parses KEY=VALUE and skips comments/blank lines', () => {
    const parsed = parseLangfuseEnvFile(
      '# comment\nLANGFUSE_HOST=http://127.0.0.1:3000\n\nLANGFUSE_PUBLIC_KEY=pk-lf-x\nBAD LINE\n=nokey\n',
    );
    assert.strictEqual(parsed['LANGFUSE_HOST'], 'http://127.0.0.1:3000');
    assert.strictEqual(parsed['LANGFUSE_PUBLIC_KEY'], 'pk-lf-x');
    assert.strictEqual(Object.keys(parsed).length, 2);
  });

  test('buildLangfuseTarget builds the OTLP traces URL and Basic auth header', () => {
    const target = buildLangfuseTarget({
      publicKey: 'pk-lf-test',
      secretKey: 'sk-lf-test',
      host: 'http://127.0.0.1:3000',
    });
    assert.ok(target);
    assert.strictEqual(target.url, 'http://127.0.0.1:3000/api/public/otel/v1/traces');
    const token = Buffer.from('pk-lf-test:sk-lf-test').toString('base64');
    assert.strictEqual(target.headers['Authorization'], `Basic ${token}`);
    assert.strictEqual(target.headers['x-langfuse-ingestion-version'], '4');
  });

  test('buildLangfuseTarget normalizes hosts that already carry the OTLP path', () => {
    const target = buildLangfuseTarget({
      publicKey: 'pk',
      secretKey: 'sk',
      host: 'https://lf.example.com/api/public/otel',
    });
    assert.ok(target);
    assert.strictEqual(target.url, 'https://lf.example.com/api/public/otel/v1/traces');
  });

  test('buildLangfuseTarget returns null on incomplete credentials', () => {
    assert.strictEqual(buildLangfuseTarget({ publicKey: '', secretKey: 'sk' }), null);
    assert.strictEqual(buildLangfuseTarget({ publicKey: 'pk', secretKey: '  ' }), null);
  });

  test('session/turn/tool spans carry client.name and client.id', async () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    otelSessionStart('s-client', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-client', 'hello', 'gpt-5');
    otelToolStart('s-client', 't-client', 'Bash', {});
    otelToolEnd('s-client', 't-client', false);
    otelTurnEnd('s-client', false);
    // Assert BEFORE otelShutdown: InMemorySpanExporter.shutdown() clears its
    // stored spans (sdk-trace-base 2.x), so reading after shutdown always
    // yields an empty list.
    const spans = exporter.getFinishedSpans();
    assert.ok(spans.length >= 2);
    for (const span of spans) {
      const attrs = span.attributes as Record<string, unknown>;
      assert.strictEqual(attrs['client.name'], 'vscode-acp');
      assert.match(String(attrs['client.id']), /^[0-9a-f]{8}$/);
    }
  });

  test('spans carry the manifest version, not the placeholder', async () => {
    // EMITTER_VERSION used to be built from a runtime require('../../package.json')
    // wrapped in try/catch, which fell back to '0'. That fallback is silent: a
    // resolver change turns every span's langfuse.version/release into "0" and
    // nothing complains. It is now a static import of the manifest (the same one
    // ConnectionManager reads), so this asserts the value actually shipped.
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    otelSessionStart('s-version', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-version', 'hello', 'gpt-5');
    otelTurnEnd('s-version', false);
    const spans = exporter.getFinishedSpans();
    assert.ok(spans.length >= 1);
    // Compared against the manifest itself rather than a literal, so a version
    // bump updates this assertion instead of breaking it.
    const expected = String(manifestVersion);
    assert.ok(expected && expected !== 'undefined', 'the manifest really has a version');
    for (const span of spans) {
      const attrs = span.attributes as Record<string, unknown>;
      assert.strictEqual(attrs['langfuse.version'], expected);
      assert.strictEqual(attrs['langfuse.release'], expected);
      assert.notStrictEqual(attrs['langfuse.version'], '0', 'must not be the placeholder');
    }
  });
});

suite('OTel: memory.recall phase spans', () => {
  test('phase spans nest under the turn and carry count attrs', () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    otelSessionStart('s-phase', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-phase', 'hello');
    const span = otelPhaseStart('s-phase', 'memory.recall', { 'memory.include_skills': '1' });
    assert.ok(span);
    otelPhaseEnd(span, false, { 'memory.hits': '3', 'memory.skill_count': '2' }, {
      input: { query: 'q1', agent: 'claude' },
      output: 'recalled blob',
    });
    // Unknown session → undefined, never throws (callers instrument unconditionally).
    assert.strictEqual(otelPhaseStart('no-such-session', 'memory.recall', {}), undefined);
    otelTurnEnd('s-phase', false);
    const spans = exporter.getFinishedSpans();
    const phase = spans.find((s) => s.name === 'memory.recall');
    assert.ok(phase);
    const attrs = phase.attributes as Record<string, unknown>;
    assert.strictEqual(attrs['memory.hits'], '3');
    assert.strictEqual(attrs['memory.skill_count'], '2');
    assert.strictEqual(attrs['client.name'], 'vscode-acp');
    // memory.recall 是检索步骤 → Langfuse retriever 型（otelPhaseStart 单一来源）。
    assert.strictEqual(attrs['langfuse.observation.type'], 'retriever');
    // Langfuse-mapped content panels (langfuse.observation.input/output).
    assert.strictEqual(attrs['langfuse.observation.input'], '{"query":"q1","agent":"claude"}');
    assert.strictEqual(attrs['langfuse.observation.output'], 'recalled blob');
    const turn = spans.find((s) => s.name.startsWith('invoke_agent'));
    assert.ok(turn);
    assert.strictEqual(phase.parentSpanContext?.spanId, turn.spanContext().spanId);
  });
});

suite('OTel: per-iteration chat spans between tool calls', () => {
  let exporter: InMemorySpanExporter;
  let handler: SessionUpdateHandler;

  setup(() => {
    exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    handler = new SessionUpdateHandler();
  });

  teardown(async () => {
    await otelShutdown();
  });

  test('one chat span per iteration, parented under the turn root', () => {
    otelSessionStart('s-chat', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-chat', 'do things', 'model-x');
    handler.handleUpdate(
      frame('s-chat', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash' }),
    );
    handler.handleUpdate(
      frame('s-chat', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
    );
    handler.handleUpdate(
      frame('s-chat', { sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Edit' }),
    );
    handler.handleUpdate(
      frame('s-chat', { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' }),
    );
    otelTurnEnd('s-chat', false);

    const chats = exporter.getFinishedSpans().filter((s) => s.name === 'chat');
    // Two tool calls = three model iterations: before t1, between t1 and t2,
    // and the final answer step after t2.
    assert.strictEqual(chats.length, 3);
    assert.strictEqual(chats[0].attributes['acp.iteration'], '1');
    assert.strictEqual(chats[2].attributes['acp.iteration'], '3');
    assert.strictEqual(chats[0].attributes['gen_ai.request.model'], 'model-x');
    assert.strictEqual(chats[0].attributes['langfuse.observation.type'], 'generation');
    const turn = exporter.getFinishedSpans().find((s) => s.name.startsWith('invoke_agent'));
    assert.ok(turn);
    for (const chat of chats) {
      assert.strictEqual(chat.parentSpanContext?.spanId, turn.spanContext().spanId);
    }
  });

  test('a turn without tool calls still gets one chat span', () => {
    otelSessionStart('s-noTool', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-noTool', 'just answer', 'model-y');
    otelTurnEnd('s-noTool', false);
    const chats = exporter.getFinishedSpans().filter((s) => s.name === 'chat');
    assert.strictEqual(chats.length, 1);
    assert.strictEqual(chats[0].attributes['acp.iteration'], '1');
  });
});

suite('OTel: chat span TTFT from streamed chunks', () => {
  test('the first streamed chunk stamps the open chat span, later ones do not', () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    const handler = new SessionUpdateHandler();
    otelSessionStart('s-ttft', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-ttft', 'prompt', 'model-x');
    handler.handleUpdate(
      frame('s-ttft', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }),
    );
    handler.handleUpdate(
      frame('s-ttft', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' more' } }),
    );
    handler.handleUpdate(
      frame('s-ttft', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash' }),
    );
    handler.handleUpdate(
      frame('s-ttft', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
    );
    otelTurnEnd('s-ttft', false);

    const chats = exporter.getFinishedSpans().filter((s) => s.name === 'chat');
    assert.strictEqual(chats.length, 2);
    const ttft = chats[0].attributes['langfuse.observation.completion_start_time'];
    assert.ok(ttft, 'first iteration got a TTFT stamp');
    assert.ok(!Number.isNaN(Date.parse(String(ttft))), 'TTFT is a parseable ISO instant');
    // Output panel: streamed text accumulated for the iteration.
    // Raw text in the panel (a JSON-encoded string shows escape quotes).
    assert.strictEqual(chats[0].attributes['langfuse.observation.output'], 'hi more');
    assert.strictEqual(
      chats[0].attributes['langfuse.observation.input'],
      JSON.stringify([{ role: 'user', content: 'prompt' }]),
    );
    // Second iteration saw no chunks → no stamp (Langfuse shows "—", honest).
    assert.strictEqual(chats[1].attributes['langfuse.observation.completion_start_time'], undefined);
    assert.strictEqual(chats[1].attributes['langfuse.observation.output'], undefined);
  });
});

suite('OTel: usage stays with the gateway; tool input fallback', () => {
  test('usage_update does not stamp usage on chat spans; tool input falls back to title', () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    const handler = new SessionUpdateHandler();
    otelSessionStart('s-usage', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-usage', 'prompt', 'model-x');
    handler.handleUpdate(
      frame('s-usage', {
        sessionUpdate: 'usage_update',
        used: 100,
        size: 200000,
        inputTokens: 1200,
        outputTokens: 34,
        cacheReadInputTokens: 900,
      }),
    );
    handler.handleUpdate(
      frame('s-usage', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'curl -s example' }),
    );
    handler.handleUpdate(
      frame('s-usage', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
    );
    otelTurnEnd('s-usage', false);

    const chats = exporter.getFinishedSpans().filter((s) => s.name === 'chat');
    // usage arrived during iteration 1; the tool_call opened iteration 2.
    assert.strictEqual(chats.length, 2);
    // Proxy-backed agents already bill each HTTP call on the gateway span.
    // usage_update is a context-window meter, so chat spans must not copy it.
    for (const chat of chats) {
      for (const key of Object.keys(chat.attributes)) {
        assert.ok(!key.startsWith('gen_ai.usage.'), `unexpected usage attr ${key}`);
      }
      assert.strictEqual(chat.attributes['langfuse.observation.usage_details'], undefined);
    }
    const [tool] = exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool Bash');
    assert.ok(tool, 'tool span without rawInput still ends');
    assert.strictEqual(tool.attributes['gen_ai.tool.name'], 'Bash');
    assert.strictEqual(tool.attributes['gen_ai.tool.call.arguments'], 'curl -s example');
    assert.strictEqual(
      exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool curl').length,
      0,
      'the command text stays out of the tool name',
    );
  });

  test('a shell call named after the first command word is recorded as Bash', async () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    const handler = new SessionUpdateHandler();
    otelSessionStart('s-bash', 'Cursor', '/workspace/app');
    otelTurnStart('s-bash', 'prompt', 'grok-4.7');
    const command = 'set -a && source ~/.config/langfuse/env && set +a';
    handler.handleUpdate(
      frame('s-bash', {
        sessionUpdate: 'tool_call',
        toolCallId: 't-bash',
        title: command,
        rawInput: { command, description: 'Load Langfuse credentials' },
      }),
    );
    handler.handleUpdate(
      frame('s-bash', { sessionUpdate: 'tool_call_update', toolCallId: 't-bash', status: 'completed' }),
    );
    handler.handleUpdate(
      frame('s-bash', {
        sessionUpdate: 'tool_call',
        toolCallId: 't-read',
        title: 'read_file',
        rawInput: { target_file: '/tmp/note.md' },
      }),
    );
    handler.handleUpdate(
      frame('s-bash', { sessionUpdate: 'tool_call_update', toolCallId: 't-read', status: 'completed' }),
    );
    handler.handleUpdate(
      frame('s-bash', {
        sessionUpdate: 'tool_call',
        toolCallId: 't-write',
        title: 'write',
        rawInput: { command: 'strReplace', path: '/tmp/note.md' },
      }),
    );
    handler.handleUpdate(
      frame('s-bash', { sessionUpdate: 'tool_call_update', toolCallId: 't-write', status: 'completed' }),
    );
    otelTurnEnd('s-bash', false);

    const [shell] = exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool Bash');
    assert.ok(shell, 'shell call is named Bash');
    assert.strictEqual(shell.attributes['gen_ai.tool.name'], 'Bash');
    assert.match(String(shell.attributes['gen_ai.tool.call.arguments']), /set -a && source/);
    assert.strictEqual(
      exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool set').length,
      0,
      'the first word of the command is not the tool name',
    );
    assert.strictEqual(exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool read_file').length, 1);
    assert.strictEqual(exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool write').length, 1);
    otelSessionEnd('s-bash');
    await otelShutdown();
  });
});

suite('OTel: turn model backfill', () => {
  test('otelSetTurnModel stamps the open chat span and names future ones', () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    const handler = new SessionUpdateHandler();
    otelSessionStart('s-model', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-model', 'prompt'); // no model known yet
    otelSetTurnModel('s-model', 'model-z');
    handler.handleUpdate(
      frame('s-model', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash' }),
    );
    handler.handleUpdate(
      frame('s-model', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
    );
    otelTurnEnd('s-model', false);

    const chats = exporter.getFinishedSpans().filter((s) => s.name === 'chat');
    assert.strictEqual(chats.length, 2);
    // First span was created before the model arrived; backfill renames it
    // and stamps the Provided Model Name.
    assert.strictEqual(chats[0].name, 'chat');
    assert.strictEqual(chats[0].attributes['gen_ai.request.model'], 'model-z');
    assert.strictEqual(chats[0].attributes['gen_ai.request.model'], 'model-z');
    assert.strictEqual(chats[0].attributes['langfuse.observation.model.name'], 'model-z');
    // Second span picks the model up in its name and attributes.
    assert.strictEqual(chats[1].name, 'chat');
    assert.strictEqual(chats[1].attributes['gen_ai.request.model'], 'model-z');
  });

  test('Auto model id default is recorded on the chat generation', () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    otelSessionStart('s-default', 'Cursor', '/workspace/app');
    otelTurnStart('s-default', 'prompt');
    otelSetTurnModel('s-default', 'default');
    otelTurnEnd('s-default', false);

    const chats = exporter.getFinishedSpans().filter((s) => s.name === 'chat');
    assert.strictEqual(chats.length, 1);
    assert.strictEqual(chats[0].name, 'chat');
    assert.strictEqual(chats[0].attributes['gen_ai.request.model'], 'default');
    assert.strictEqual(chats[0].attributes['langfuse.observation.model.name'], 'default');
  });

  test('a later model applies from the next chat, and Auto records default', () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    const handler = new SessionUpdateHandler();
    otelSessionStart('s-switch', 'Cursor', '/workspace/app');
    otelTurnStart('s-switch', 'prompt', 'grok-4.7', { reasoning_effort: 'high' });
    otelSetTurnModel('s-switch', 'kimi-k3');
    handler.handleUpdate(
      frame('s-switch', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read' }),
    );
    handler.handleUpdate(
      frame('s-switch', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
    );
    otelSetTurnModel('s-switch', 'default');
    otelSetTurnModelParameters('s-switch', {});
    handler.handleUpdate(
      frame('s-switch', { sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Read' }),
    );
    handler.handleUpdate(
      frame('s-switch', { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' }),
    );
    otelTurnEnd('s-switch', false);

    const chats = exporter.getFinishedSpans().filter((s) => s.name === 'chat');
    assert.strictEqual(chats.length, 3);
    assert.strictEqual(chats[0].attributes['gen_ai.request.model'], 'grok-4.7');
    assert.strictEqual(chats[0].attributes['langfuse.observation.model.name'], 'grok-4.7');
    assert.strictEqual(chats[1].attributes['gen_ai.request.model'], 'kimi-k3');
    assert.strictEqual(chats[1].attributes['langfuse.observation.model.name'], 'kimi-k3');
    assert.strictEqual(chats[2].attributes['gen_ai.request.model'], 'default');
    assert.strictEqual(chats[2].attributes['langfuse.observation.model.name'], 'default');
    assert.strictEqual(chats[2].attributes['langfuse.observation.model.parameters'], undefined);
  });
});

suite('OTel: Cursor/Grok turn usage', () => {
  test('ACP PromptUsage converts inclusive cache and reasoning into exclusive buckets', () => {
    const usage = acpTurnUsageFromPayload({
      modelId: 'grok-4.7',
      inputTokens: 2137057,
      outputTokens: 26549,
      cachedReadTokens: 1965696,
      reasoningTokens: 7544,
      usage: {
        inputTokens: 2137057,
        outputTokens: 26549,
        cachedReadTokens: 1965696,
        cacheCreationTokens: 0,
        reasoningTokens: 7544,
        modelCalls: 17,
        modelUsage: { 'grok-4.7': { inputTokens: 2137057 } },
      },
    });
    assert.ok(usage);
    assert.strictEqual(usage!.modelId, 'grok-4.7');
    const autoUsage = acpTurnUsageFromPayload({
      modelId: 'default',
      inputTokens: 10,
      outputTokens: 2,
      modelUsage: { default: { inputTokens: 10, outputTokens: 2 } },
    });
    assert.strictEqual(autoUsage!.modelId, 'default');
    assert.strictEqual(usage!.modelCalls, 17);
    assert.deepStrictEqual(exclusiveUsageFromAcp(usage!), {
      input: 171361,
      output: 19005,
      cache_read_input_tokens: 1965696,
      reasoning_tokens: 7544,
      total: 2163606,
    });
  });

  test('turn_completed usage is stamped once on the last chat generation', () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    const handler = new SessionUpdateHandler();
    otelSessionStart('s-acp-usage', 'Cursor', '/workspace/app');
    otelTurnStart('s-acp-usage', 'prompt');
    handler.handleUpdate(
      frame('s-acp-usage', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read' }),
    );
    handler.handleUpdate(
      frame('s-acp-usage', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
    );
    otelSetTurnUsage('s-acp-usage', {
      sessionUpdate: 'turn_completed',
      usage: {
        inputTokens: 383450,
        outputTokens: 239,
        cachedReadTokens: 382208,
        cacheCreationTokens: 0,
        reasoningTokens: 174,
        modelCalls: 2,
        modelUsage: {
          'grok-4.7': {
            inputTokens: 383450,
            outputTokens: 239,
            cachedReadTokens: 382208,
            reasoningTokens: 174,
          },
        },
      },
    });
    otelSetTurnModelParameters('s-acp-usage', { reasoning_effort: 'high' });
    otelTurnEnd('s-acp-usage', false);

    const chats = exporter.getFinishedSpans().filter((s) => s.name === 'chat');
    assert.strictEqual(chats.length, 2);
    assert.strictEqual(chats[0].attributes['langfuse.observation.usage_details'], undefined);
    assert.strictEqual(chats[1].name, 'chat');
    assert.strictEqual(chats[1].attributes['gen_ai.request.model'], 'grok-4.7');
    assert.strictEqual(chats[1].attributes['gen_ai.request.model'], 'grok-4.7');
    assert.strictEqual(
      chats[1].attributes['langfuse.observation.usage_details'],
      JSON.stringify({
        input: 1242,
        output: 65,
        total: 383689,
        cache_read_input_tokens: 382208,
        reasoning_tokens: 174,
      }),
    );
    assert.strictEqual(chats[1].attributes['gen_ai.usage.input_tokens'], 383450);
    assert.strictEqual(chats[1].attributes['gen_ai.usage.output_tokens'], 239);
    assert.strictEqual(chats[1].attributes['gen_ai.usage.cache_read.input_tokens'], 382208);
    assert.strictEqual(chats[1].attributes['gen_ai.usage.reasoning.output_tokens'], 174);
    assert.strictEqual(chats[1].attributes['acp.model_calls'], 2);
    assert.strictEqual(
      chats[1].attributes['langfuse.observation.model.parameters'],
      JSON.stringify({ reasoning_effort: 'high' }),
    );
  });
});

suite('OTel: live turn root for the whole turn', () => {
  test('root exports only when the turn ends', () => {
    const exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    otelSessionStart('s-live', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-live', 'long turn');
    const roots = () => exporter.getFinishedSpans().filter((s) => s.name.startsWith('invoke_agent'));
    assert.strictEqual(roots().length, 0, 'open root is not exported yet');
    otelTurnEnd('s-live', false);
    assert.strictEqual(roots().length, 1, 'turn end exports the root');
  });
});

suite('OTel: compaction becomes a compact graph node', () => {
  let exporter: InMemorySpanExporter;
  let handler: SessionUpdateHandler;

  setup(() => {
    exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    handler = new SessionUpdateHandler();
    otelSessionStart('s-c', 'Claude Code', '/workspace/app');
    otelTurnStart('s-c', '/compact', 'claude-x');
  });

  teardown(async () => {
    await otelShutdown();
  });

  const compacts = () => exporter.getFinishedSpans().filter((s) => s.name === 'compact');

  test('tool_call + completed yields one compact node carrying the summary', () => {
    handler.handleUpdate(
      frame('s-c', {
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        title: 'Context compacting',
        status: 'in_progress',
        _meta: { contextCompaction: true, compactTrigger: 'manual', compactPreTokens: 100000 },
      }),
    );
    handler.handleUpdate(
      frame('s-c', {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        _meta: { contextCompaction: true, compactSummary: 'the post-compact summary' },
      }),
    );
    assert.strictEqual(compacts().length, 1, 'exactly one compact node');
    const [span] = compacts();
    assert.strictEqual(span.attributes['langfuse.observation.output'], 'the post-compact summary');
    assert.strictEqual(span.attributes['compact.trigger'], 'manual');
    assert.strictEqual(span.attributes['compact.pre_tokens'], '100000');
    assert.strictEqual(
      exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool Context compacting').length,
      0,
      'the compact call is not also a tool span',
    );
  });

  test('a stray completed without a start frame still yields a node', () => {
    handler.handleUpdate(
      frame('s-c', {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c2',
        status: 'completed',
        _meta: { contextCompaction: true, compactSummary: 'summary only' },
      }),
    );
    assert.strictEqual(compacts().length, 1);
    assert.strictEqual(compacts()[0].attributes['langfuse.observation.output'], 'summary only');
  });

  test('a failed compaction marks the node ERROR', () => {
    handler.handleUpdate(
      frame('s-c', {
        sessionUpdate: 'tool_call',
        toolCallId: 'c3',
        title: 'Context compacting',
        status: 'in_progress',
        _meta: { contextCompaction: true },
      }),
    );
    handler.handleUpdate(
      frame('s-c', {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c3',
        status: 'failed',
        _meta: { contextCompaction: true },
      }),
    );
    assert.strictEqual(compacts().length, 1);
    assert.strictEqual(compacts()[0].status.code, SpanStatusCode.ERROR);
  });

  test('turn end force-closes a compaction that never completed', () => {
    handler.handleUpdate(
      frame('s-c', {
        sessionUpdate: 'tool_call',
        toolCallId: 'c4',
        title: 'Context compacting',
        status: 'in_progress',
        _meta: { contextCompaction: true, compactTrigger: 'auto' },
      }),
    );
    assert.strictEqual(compacts().length, 0, 'open compaction is not exported yet');
    otelTurnEnd('s-c', false);
    assert.strictEqual(compacts().length, 1, 'turn end exports the leftover compaction');
    assert.strictEqual(compacts()[0].attributes['compact.summary'], 'missing');
  });
});

/**
 * Cross-process propagation.
 *
 * A turn's root span is the trace root, so handing its context to the other two
 * processes (agent adapter → CLI, and the proxy fetches) is the only way the
 * whole chain lands in one trace. Before this, a vscode-acp turn and its
 * agent-core run were two unrelated traces joined only by session id.
 */
suite('OTel: turn context is propagated out of the extension host', () => {
  let exporter: InMemorySpanExporter;

  setup(() => {
    exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    otelSessionStart('s-prop', 'Claude Code', '/workspace/app');
    otelTurnStart('s-prop', 'hello', 'claude-x');
  });

  teardown(async () => {
    await otelShutdown();
  });

  test('traceparent + x-session-id point at the turn root', () => {
    const headers = otelTurnPropagation('s-prop');
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-(0[01])$/.exec(headers.traceparent ?? '');
    assert.ok(match, `not a v00 traceparent: ${headers.traceparent}`);
    assert.strictEqual(headers['x-session-id'], 's-prop');
    assert.strictEqual(headers['x-user-id'], 'zaedinzeng');
    assert.strictEqual(headers.baggage, 'session.id=s-prop');

    // The parent id must be the TURN ROOT, not some intermediate span: agent-core
    // adopts it as its run span's parent, so pointing at a span that never gets
    // exported would leave the whole downstream chain dangling.
    const rootContext = otelTurnContext('s-prop');
    const rootSpanContext = rootContext && trace.getSpanContext(rootContext);
    assert.ok(rootSpanContext, 'turn root span context must exist while the turn is open');
    assert.strictEqual(match![1], rootSpanContext!.traceId);
    assert.strictEqual(match![2], rootSpanContext!.spanId);
  });

  test('a session with no open turn propagates nothing', () => {
    // Merging the result must be unconditional, so "nothing" has to be `{}`
    // rather than `{traceparent: undefined}`.
    assert.deepStrictEqual(otelTurnPropagation('s-unknown'), {});
    otelTurnEnd('s-prop', false);
    assert.deepStrictEqual(otelTurnPropagation('s-prop'), {});
  });
});

/**
 * A take with no ACP session stays its own dictate-prompt trace. When the
 * session is already open, the take nests under the turn root that the next
 * send continues, so voice, ASR, and the chat share one trace. Live partials
 * and the final decode nest under the take, and STT propagation points at the
 * open transcribe-audio span so asr-gateway joins that take.
 */
suite('OTel: dictation takes are their own traces', () => {
  let exporter: InMemorySpanExporter;

  setup(() => {
    exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
  });

  teardown(async () => {
    await otelShutdown();
  });

  const finished = (name: string) => exporter.getFinishedSpans().filter((s) => s.name === name);

  test('one take nests receive, partial STT, final STT and corrector under dictate-prompt', () => {
    const id = otelDictationStart({ sessionId: 's-dict', sampleRate: 16000 });
    assert.ok(id !== undefined);
    otelDictationSttStart(id!, { isFinal: false, audioBytes: 3200, sampleRate: 16000 });
    const partialHeaders = otelDictationPropagation(id);
    otelDictationSttEnd(id!, { text: '你好', model: 'faster-whisper:small' });
    otelDictationReceiveEnd(id!, { bytes: 6400, durationSec: 0.2, sampleRate: 16000, channels: 1 });
    otelDictationSttStart(id!, { isFinal: true, audioBytes: 6400, sampleRate: 16000, durationSec: 0.2 });
    const finalHeaders = otelDictationPropagation(id);
    otelDictationSttEnd(id!, { text: '你好世界', minConf: 0.91, model: 'faster-whisper:small' });
    otelDictationCorrectorStart(id!, {
      model: 'qwen25-7b',
      input: '你好世界',
      parameters: { temperature: 0, stream: false },
    });
    const correctorHeaders = otelDictationPropagation(id);
    otelDictationCorrectorEnd(id!, { output: '你好世界', acted: false, usage: { input: 12, output: 4 } });
    otelDictationEnd(id!, { output: '你好世界' });

    const roots = finished('dictate-prompt');
    assert.strictEqual(roots.length, 1);
    const root = roots[0];
    assert.strictEqual(root.attributes['langfuse.trace.name'], 'dictate-prompt');
    assert.strictEqual(root.attributes['langfuse.session.id'], 's-dict');
    assert.strictEqual(root.attributes['langfuse.observation.output'], '你好世界');
    assert.ok(String(root.attributes['langfuse.observation.input']).includes('"format":"wav"'));
    assert.ok(!String(root.attributes['langfuse.observation.input']).includes('RIFF'));

    const receive = finished('receive-audio')[0];
    const stt = finished('transcribe-audio');
    const corrector = finished('correct-transcript')[0];
    assert.ok(receive);
    assert.strictEqual(stt.length, 2);
    assert.ok(corrector);
    for (const child of [receive, ...stt, corrector]) {
      assert.strictEqual(child.spanContext().traceId, root.spanContext().traceId);
      assert.strictEqual(child.parentSpanContext?.spanId, root.spanContext().spanId);
    }
    assert.strictEqual(stt[0].attributes['stt.is_final'], 'false');
    assert.strictEqual(stt[1].attributes['stt.is_final'], 'true');
    assert.strictEqual(stt[0].attributes['langfuse.observation.type'], 'generation');
    assert.strictEqual(stt[1].attributes['langfuse.observation.type'], 'generation');
    assert.strictEqual(stt[0].attributes['langfuse.observation.model.name'], 'faster-whisper:small');
    assert.strictEqual(stt[1].attributes['langfuse.observation.model.name'], 'faster-whisper:small');
    assert.strictEqual(stt[1].attributes['gen_ai.request.model'], 'faster-whisper:small');
    assert.strictEqual(stt[1].attributes['langfuse.observation.output'], '你好世界');
    assert.strictEqual(corrector.attributes['langfuse.observation.type'], 'generation');
    assert.strictEqual(corrector.attributes['gen_ai.request.model'], 'qwen25-7b');
    assert.strictEqual(corrector.attributes['gen_ai.request.temperature'], 0);
    assert.strictEqual(corrector.attributes['gen_ai.request.stream'], false);
    assert.strictEqual(
      corrector.attributes['langfuse.observation.model.parameters'],
      JSON.stringify({ temperature: 0, stream: false }),
    );
    assert.strictEqual(corrector.attributes['gen_ai.usage.input_tokens'], 12);

    const partialMatch = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(partialHeaders.traceparent ?? '');
    const finalMatch = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(finalHeaders.traceparent ?? '');
    const correctorMatch = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(correctorHeaders.traceparent ?? '');
    assert.ok(partialMatch && finalMatch && correctorMatch);
    assert.strictEqual(partialMatch![1], root.spanContext().traceId);
    assert.strictEqual(partialMatch![2], stt[0].spanContext().spanId);
    assert.strictEqual(finalMatch![2], stt[1].spanContext().spanId);
    assert.strictEqual(correctorMatch![2], corrector.spanContext().spanId);
    assert.strictEqual(partialHeaders['x-session-id'], 's-dict');
    assert.ok(partialHeaders['x-user-id']);
  });

  test('a cancelled take ends every open child and marks the root ERROR', () => {
    const id = otelDictationStart({ sessionId: 's-cancel', sampleRate: 16000 });
    otelDictationSttStart(id!, { isFinal: false, audioBytes: 100, sampleRate: 16000 });
    otelDictationEnd(id!, { failed: true, reason: 'cancelled' });
    const root = finished('dictate-prompt')[0];
    assert.strictEqual(root.status.code, SpanStatusCode.ERROR);
    assert.strictEqual(finished('receive-audio').length, 1);
    assert.strictEqual(finished('transcribe-audio').length, 1);
    assert.strictEqual(finished('receive-audio')[0].status.code, SpanStatusCode.ERROR);
    assert.deepStrictEqual(otelDictationPropagation(), {});
  });

  test('a new take supersedes the previous open take', () => {
    const first = otelDictationStart({ sessionId: 's-one', sampleRate: 16000 });
    const second = otelDictationStart({ sessionId: 's-two', sampleRate: 16000 });
    assert.notStrictEqual(first, second);
    otelDictationEnd(first!, { output: 'stale' });
    otelDictationEnd(second!, { output: 'kept' });
    const roots = finished('dictate-prompt');
    assert.strictEqual(roots.length, 2);
    const kept = roots.find((s) => s.attributes['langfuse.observation.output'] === 'kept');
    const stale = roots.find((s) => s.attributes['langfuse.session.id'] === 's-one');
    assert.ok(kept);
    assert.ok(stale);
    assert.strictEqual(stale!.status.code, SpanStatusCode.ERROR);
  });

  test('dictation during an open chat turn waits for the next send', () => {
    otelSessionStart('s-turn', 'Codex CLI', '/workspace/app');
    otelTurnStart('s-turn', 'hello', 'gpt-5');
    const id = otelDictationStart({ sessionId: 's-turn', sampleRate: 16000 });
    otelDictationReceiveEnd(id!, { bytes: 3200, durationSec: 0.1, sampleRate: 16000, channels: 1 });
    otelDictationSttStart(id!, { isFinal: true, audioBytes: 3200, sampleRate: 16000, durationSec: 0.1 });
    otelDictationSttEnd(id!, { text: 'dictated', model: 'faster-whisper:small' });
    otelDictationEnd(id!, { output: 'dictated' });
    otelTurnEnd('s-turn', false);
    const firstTurn = finished('invoke_agent Codex CLI').find((span) => span.attributes['langfuse.observation.input'] === 'hello');
    const take = finished('dictate-prompt')[0];
    assert.ok(firstTurn && take);
    assert.notStrictEqual(firstTurn!.spanContext().traceId, take.spanContext().traceId);

    otelTurnStart('s-turn', 'dictated', 'gpt-5');
    otelTurnEnd('s-turn', false);
    const nextTurn = finished('invoke_agent Codex CLI').find((span) => span.attributes['langfuse.observation.input'] === 'dictated');
    const chat = finished('chat').find((span) => span.spanContext().traceId === take.spanContext().traceId);
    assert.ok(nextTurn && chat);
    assert.strictEqual(nextTurn!.spanContext().traceId, take.spanContext().traceId);
    assert.strictEqual(take.parentSpanContext?.spanId, nextTurn!.spanContext().spanId);
    assert.strictEqual(chat!.parentSpanContext?.spanId, nextTurn!.spanContext().spanId);
  });

  test('a dictated prompt keeps voice, ASR, and the chat on one trace', () => {
    otelSessionStart('s-voice', 'Cursor', '/workspace/app');
    const id = otelDictationStart({ sessionId: 's-voice', sampleRate: 16000 });
    assert.ok(id !== undefined);
    const partialHeaders = (() => {
      otelDictationSttStart(id!, { isFinal: false, audioBytes: 3200, sampleRate: 16000 });
      const headers = otelDictationPropagation(id);
      otelDictationSttEnd(id!, { text: '你好', model: 'faster-whisper:small' });
      return headers;
    })();
    otelDictationReceiveEnd(id!, { bytes: 6400, durationSec: 0.2, sampleRate: 16000, channels: 1 });
    otelDictationSttStart(id!, { isFinal: true, audioBytes: 6400, sampleRate: 16000, durationSec: 0.2 });
    otelDictationSttEnd(id!, { text: '你好世界', minConf: 0.91, model: 'faster-whisper:small' });
    otelDictationCorrectorStart(id!, {
      model: 'qwen25-7b',
      input: '你好世界',
      parameters: { temperature: 0, stream: false },
    });
    otelDictationCorrectorEnd(id!, { output: '你好世界', acted: false, usage: { input: 12, output: 4 } });
    otelDictationEnd(id!, { output: '你好世界' });

    otelTurnStart('s-voice', '你好世界', 'default');
    otelTurnEnd('s-voice', false);

    const roots = finished('invoke_agent Cursor');
    assert.strictEqual(roots.length, 1);
    const root = roots[0];
    assert.strictEqual(root.attributes['langfuse.trace.name'], 'invoke_agent Cursor');
    assert.strictEqual(root.attributes['langfuse.observation.input'], '你好世界');
    assert.strictEqual(finished('dictate-prompt').length, 1);
    const take = finished('dictate-prompt')[0];
    assert.strictEqual(take.spanContext().traceId, root.spanContext().traceId);
    assert.strictEqual(take.parentSpanContext?.spanId, root.spanContext().spanId);
    assert.strictEqual(take.attributes['langfuse.observation.output'], '你好世界');

    const receive = finished('receive-audio')[0];
    const stt = finished('transcribe-audio');
    const corrector = finished('correct-transcript')[0];
    const chat = finished('chat')[0];
    assert.ok(receive && corrector && chat);
    assert.strictEqual(stt.length, 2);
    for (const child of [receive, ...stt, corrector]) {
      assert.strictEqual(child.spanContext().traceId, root.spanContext().traceId);
      assert.strictEqual(child.parentSpanContext?.spanId, take.spanContext().spanId);
    }
    assert.strictEqual(chat.spanContext().traceId, root.spanContext().traceId);
    assert.strictEqual(chat.parentSpanContext?.spanId, root.spanContext().spanId);

    const partialMatch = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(partialHeaders.traceparent ?? '');
    assert.ok(partialMatch);
    assert.strictEqual(partialMatch![1], root.spanContext().traceId);
    assert.strictEqual(partialMatch![2], stt[0].spanContext().spanId);
  });
});

/**
 * Cursor/Grok re-emits earlier-turn history after session/load, tagged
 * `_meta.isReplay`. Those frames can arrive after session/prompt has already
 * opened this turn's trace. They must still reach the webview, but they are
 * not work of the current turn.
 */
suite('OTel: history replay is not recorded on the open turn', () => {
  let exporter: InMemorySpanExporter;
  let handler: SessionUpdateHandler;

  setup(() => {
    exporter = new InMemorySpanExporter();
    initOtelForTesting(exporter);
    handler = new SessionUpdateHandler();
    otelSessionStart('s-replay', 'Cursor', '/workspace/app');
    otelTurnStart('s-replay', 'search ACP tracing', 'grok-4.7');
  });

  teardown(async () => {
    await otelShutdown();
  });

  test('isReplay is read from the notification _meta Cursor stamps', () => {
    assert.strictEqual(
      isReplaySessionUpdate(replayFrame('s-replay', { sessionUpdate: 'tool_call', toolCallId: 'old-1' })),
      true,
    );
    assert.strictEqual(
      isReplaySessionUpdate(frame('s-replay', { sessionUpdate: 'tool_call', toolCallId: 'live-1' })),
      false,
    );
    assert.strictEqual(
      isReplaySessionUpdate(frame('s-replay', { sessionUpdate: 'tool_call', toolCallId: 'replay-1-2' })),
      true,
    );
  });

  test('replayed tools and old replies stay off the current turn trace', () => {
    const seen: string[] = [];
    handler.addListener((update) => {
      seen.push(String((update as { update?: { sessionUpdate?: unknown } }).update?.sessionUpdate ?? ''));
    });

    handler.handleUpdate(
      replayFrame('s-replay', {
        sessionUpdate: 'tool_call',
        toolCallId: 'hist-1',
        title: 'rtk git status',
        status: 'completed',
      }),
    );
    handler.handleUpdate(
      replayFrame('s-replay', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'previous turn reply' },
      }),
    );
    handler.handleUpdate(
      replayFrame('s-replay', {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'previous turn thought' },
      }),
    );
    handler.handleUpdate(
      frame('s-replay', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'current turn reply' },
      }),
    );
    handler.handleUpdate(
      frame('s-replay', { sessionUpdate: 'tool_call', toolCallId: 'live-1', title: 'read_file' }),
    );
    handler.handleUpdate(
      frame('s-replay', { sessionUpdate: 'tool_call_update', toolCallId: 'live-1', status: 'completed' }),
    );
    otelTurnEnd('s-replay', false);

    assert.deepStrictEqual(seen, [
      'tool_call',
      'agent_message_chunk',
      'agent_thought_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
    ]);
    assert.strictEqual(
      exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool rtk').length,
      0,
      'historical replay tools must not become current-turn children',
    );
    assert.strictEqual(
      exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool Bash').length,
      0,
      'a replayed shell command must not become a current-turn Bash span',
    );
    const live = exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool read_file');
    assert.strictEqual(live.length, 1, 'live current-turn tools are still recorded');

    const chats = exporter.getFinishedSpans().filter((s) => s.name === 'chat');
    assert.strictEqual(chats.length, 2, 'replay must not close/reopen extra chat iterations');
    assert.strictEqual(chats[0].attributes['langfuse.observation.output'], 'current turn reply');
    const turn = exporter.getFinishedSpans().find((s) => s.name.startsWith('invoke_agent'));
    assert.ok(turn);
    assert.strictEqual(turn!.attributes['langfuse.observation.output'], 'current turn reply');
  });
});
