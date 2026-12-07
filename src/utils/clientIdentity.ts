/**
 * 客户端归因（与 responses-vllm-proxy 的 X-Client-Name / X-Client-Id 约定一致）。
 *
 * 扩展宿主里所有直连 proxy（:8317）的 fetch 都应带上这两个头，proxy 的日志行
 * 和 OTel span 就能区分"哪类客户端发的"。实例 id 每扩展宿主进程一个（稳定、
 * 8 hex），与 OtelTrace 的 client.id 同形状但独立生成（span 归因与 HTTP 归因
 * 各自演化，互不牵制）。
 */
import { randomUUID } from 'node:crypto';

export const CLIENT_INSTANCE_ID = randomUUID().slice(0, 8);

export const CLIENT_NAME = 'vscode-acp';

/** 直连 proxy 的请求头增量；调用方与自己的 headers 合并即可。 */
export function clientAttributionHeaders(): Record<string, string> {
  return {
    'X-Client-Name': CLIENT_NAME,
    'X-Client-Id': CLIENT_INSTANCE_ID,
  };
}