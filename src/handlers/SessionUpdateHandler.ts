import { log } from '../utils/Logger';
import { SupersededTurnFilter } from './SupersededTurnFilter';
import { otelChatFirstChunk, otelSessionUpdate, type OtelToolUpdate } from '../utils/OtelTrace';

import type { SessionNotification } from '@agentclientprotocol/sdk';

export type SessionUpdateListener = (update: SessionNotification) => void;

function asMeta(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Cursor/Grok history replay is tagged on the notification, not the update body.
 * Live turn frames carry `promptId` / `turnStartMs` instead. session/load on some
 * adapters also uses synthetic `replay-*` tool ids.
 */
export function isReplaySessionUpdate(notification: SessionNotification): boolean {
  const paramsMeta = asMeta((notification as { _meta?: unknown })._meta);
  if (paramsMeta?.isReplay === true) {
    return true;
  }
  const update = (notification as { update?: { _meta?: unknown; toolCallId?: unknown } }).update;
  const updateMeta = asMeta(update?._meta);
  if (updateMeta?.isReplay === true) {
    return true;
  }
  return typeof update?.toolCallId === 'string' && update.toolCallId.startsWith('replay-');
}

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
    // History replay still has to reach the webview, but it is not work of the
    // open turn. Cursor/Grok re-emits earlier tool_call frames and assistant
    // chunks after session/load, often once session/prompt has already opened
    // this turn's trace. Recording those frames nests hundreds of 0ms tools
    // under the current invoke_agent and concatenates old replies into root
    // output.
    if (isReplaySessionUpdate(update)) {
      return;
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
