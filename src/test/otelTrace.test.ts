import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { version as manifestVersion } from '../../package.json';
import { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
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
  parseLangfuseEnvFile,
  buildLangfuseTarget,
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
    assert.deepStrictEqual(exported.sort(), ['chat model', 'invoke_agent Kiro CLI']);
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

    const chats = exporter.getFinishedSpans().filter((s) => s.name.startsWith('chat '));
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
    const chats = exporter.getFinishedSpans().filter((s) => s.name.startsWith('chat '));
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

    const chats = exporter.getFinishedSpans().filter((s) => s.name.startsWith('chat '));
    assert.strictEqual(chats.length, 2);
    const ttft = chats[0].attributes['langfuse.observation.completion_start_time'];
    assert.ok(ttft, 'first iteration got a TTFT stamp');
    assert.ok(!Number.isNaN(Date.parse(String(ttft))), 'TTFT is a parseable ISO instant');
    // Output panel: streamed text accumulated for the iteration.
    // Raw text in the panel (a JSON-encoded string shows escape quotes).
    assert.strictEqual(chats[0].attributes['langfuse.observation.output'], 'hi more');
    assert.strictEqual(chats[0].attributes['langfuse.observation.input'], '[]');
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

    const chats = exporter.getFinishedSpans().filter((s) => s.name.startsWith('chat '));
    // usage arrived during iteration 1; the tool_call opened iteration 2.
    assert.strictEqual(chats.length, 2);
    // 计费正主是网关(vllm-proxy):它的 span 对每笔调用都带服务端真实 usage。
    // chat span 再导出一份相同数字会让 Langfuse 把同一调用算两遍钱,所以
    // usage_update 不得在 chat span 上盖任何 gen_ai.usage.* 属性。
    for (const chat of chats) {
      for (const key of Object.keys(chat.attributes)) {
        assert.ok(!key.startsWith('gen_ai.usage.'), `unexpected usage attr ${key}`);
      }
    }
    const [tool] = exporter.getFinishedSpans().filter((s) => s.name === 'execute_tool curl -s example');
    assert.ok(tool, 'tool span without rawInput still ends');
    assert.strictEqual(tool.attributes['gen_ai.tool.call.arguments'], 'curl -s example');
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

    const chats = exporter.getFinishedSpans().filter((s) => s.name.startsWith('chat '));
    assert.strictEqual(chats.length, 2);
    // First span was created before the model arrived: name stays generic but
    // the attribute is stamped so its row shows the Provided Model Name.
    assert.strictEqual(chats[0].name, 'chat model');
    assert.strictEqual(chats[0].attributes['gen_ai.request.model'], 'model-z');
    // Second span picks the model up in its name and attributes.
    assert.strictEqual(chats[1].name, 'chat model-z');
    assert.strictEqual(chats[1].attributes['gen_ai.request.model'], 'model-z');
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
