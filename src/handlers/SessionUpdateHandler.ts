import { log } from '../utils/Logger';
import { SupersededTurnFilter } from './SupersededTurnFilter';
import { otelChatFirstChunk, otelChatUsage, otelSessionUpdate, type OtelToolUpdate } from '../utils/OtelTrace';

import type { SessionNotification } from '@agentclientprotocol/sdk';

export type SessionUpdateListener = (update: SessionNotification) => void;

/**
 * Routes session/update notifications to registered listeners.
 * The ChatWebviewProvider registers as a listener to forward updates to the webview.
 */
export class SessionUpdateHandler {
  private listeners: Set<SessionUpdateListener> = new Set();
  /**
   * Drops frames from a turn that a newer turn has replaced.
   *
   * This is the single choke point every session/update passes through, which is why the
   * gate lives here rather than in the webview: by the time a frame reaches the webview it
   * has already been turned into DOM, and the ordering damage is done. See
   * SupersededTurnFilter for the failure it prevents.
   */
  private readonly supersededFilter = new SupersededTurnFilter();

  addListener(listener: SessionUpdateListener): void {
    this.listeners.add(listener);
  }

  removeListener(listener: SessionUpdateListener): void {
    this.listeners.delete(listener);
  }

  handleUpdate(update: SessionNotification): void {
    const sessionId = String((update as { sessionId?: unknown })?.sessionId ?? '');
    if (this.supersededFilter.shouldDrop(sessionId, update as never)) {
      const kind = String((update as { update?: { sessionUpdate?: unknown } })?.update?.sessionUpdate ?? '?');
      log(
        `Dropped ${kind} from superseded turn ` +
          `(frame turn is older than ${this.supersededFilter.newestTurnFor(sessionId)}) — ` +
          'the previous turn is still emitting after being replaced',
      );
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(update);
      } catch (e) {
        log(`Error in session update listener: ${e}`);
      }
    }
    // OTel: tool calls from every adapter (claude-code-acp, codex-acp, pi-acp)
    // arrive here as tool_call / tool_call_update notifications — one
    // execute_tool span per toolCallId (see utils/OtelTrace).
    const otelUpdate = (update as { update?: OtelToolUpdate }).update;
    otelSessionUpdate(sessionId, otelUpdate);
    // TTFT + Output panel: the extension sees the chunk stream even though the
    // model call happens in the CLI subprocess. First chunk stamps the open
    // chat span's completion_start_time; all chunks accumulate its text.
    if (
      otelUpdate?.sessionUpdate === 'agent_message_chunk' ||
      otelUpdate?.sessionUpdate === 'agent_thought_chunk'
    ) {
      const content = (otelUpdate as { content?: unknown }).content;
      const text =
        content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string'
          ? (content as { text: string }).text
          : undefined;
      otelChatFirstChunk(sessionId, text);
    }
    // Per-call token usage (bridge forwards the CLI's breakdown on its
    // usage_update): stamp it onto the open iteration's chat span so Langfuse
    // computes cost for IDE-hosted sessions.
    if (otelUpdate?.sessionUpdate === 'usage_update') {
      const u = otelUpdate as {
        inputTokens?: unknown;
        outputTokens?: unknown;
        cacheReadInputTokens?: unknown;
      };
      const num = (v: unknown): number | undefined =>
        typeof v === 'number' && v > 0 ? v : undefined;
      otelChatUsage(sessionId, {
        input: num(u.inputTokens),
        output: num(u.outputTokens),
        cacheRead: num(u.cacheReadInputTokens),
      });
    }
  }

  /** Forget a session's turn high-water mark (session deleted / disconnected). */
  forgetSession(sessionId: string): void {
    this.supersededFilter.forget(sessionId);
  }

  dispose(): void {
    this.listeners.clear();
    this.supersededFilter.reset();
  }
}
