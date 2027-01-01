/**
 * 客户端归因（与 responses-vllm-proxy 的 X-Client-Name / X-Client-Id 约定一致）。
 *
 * 扩展宿主里所有直连 proxy（:8317）的 fetch 都应带上这两个头，proxy 的日志行
 * 和 OTel span 就能区分"哪类客户端发的"。实例 id 每扩展宿主进程一个（稳定、
 * 8 hex），与 OtelTrace 的 client.id 同形状但独立生成（span 归因与 HTTP 归因
 * 各自演化，互不牵制）。
 */
import { randomUUID } from 'node:crypto';
import { context, trace } from '@opentelemetry/api';
import { currentOtelUserId } from './OtelTrace';

export const CLIENT_INSTANCE_ID = randomUUID().slice(0, 8);

export const CLIENT_NAME = 'vscode-acp';

/** 直连 proxy 的请求头增量；调用方与自己的 headers 合并即可。 */
export function clientAttributionHeaders(): Record<string, string> {
  return {
    'X-Client-Name': CLIENT_NAME,
    'X-Client-Id': CLIENT_INSTANCE_ID,
  };
}

/**
 * 当前 OTel context 的 W3C `traceparent`（没有活动 span 时为空）。
 *
 * 直连 proxy（:8317）的 fetch 都应带上它：否则 proxy 每次请求都开一条新 trace，
 * 在 Langfuse 里表现为一排没有父节点的孤根（summarize-session、fork 的摘要调用
 * 原来就是这样）。和 `MemoryHttpClient.withTraceparent` 同一套算法，但这里只依赖
 * `@opentelemetry/api`——不拖 vscode 与 SDK，纯 mocha 的单测也能跑。
 */
export function activeTraceparent(): Record<string, string> {
  try {
    const sc = trace.getSpanContext(context.active());
    if (!sc?.traceId || !sc?.spanId) {
      return {};
    }
    const flags = (sc.traceFlags & 1) === 1 ? '01' : '00';
    return { traceparent: `00-${sc.traceId}-${sc.spanId}-${flags}` };
  } catch {
    return {};
  }
}

/**
 * 直连 proxy 的完整请求头：归因 + 传播（+ 已知时带上会话）。
 *
 * `sessionId` 要给就传 ACP 会话 id——proxy 用它把 span 归到同一个 Langfuse
 * session，和 agent-core 侧的 `langfuse.session.id` 对齐。
 */
export function proxyHeaders(sessionId?: string): Record<string, string> {
  return {
    ...clientAttributionHeaders(),
    ...activeTraceparent(),
    ...(sessionId ? { 'x-session-id': sessionId } : {}),
    'x-user-id': currentOtelUserId(),
  };
}
