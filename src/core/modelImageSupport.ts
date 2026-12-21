/**
 * Image-input capability for Agent CLI.
 *
 * Agent CLI talks to responses-vllm-proxy, which publishes `input_modalities`
 * on `/v1/models`. The ~/.codex catalogs used by Codex do not list those
 * model slugs, so a catalog miss must not decide the Agent CLI attach button.
 */

export function isAgentCliAgent(agentName: string | undefined): boolean {
  return !!agentName && /agent[\s-]?cli/i.test(agentName);
}

/** `true` only when the proxy explicitly lists `image` for that model id. */
export function imageSupportFromProxyModels(payload: unknown): Map<string, boolean> {
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { data?: unknown }).data)) {
    throw new Error('proxy /v1/models response is missing a data array');
  }
  const map = new Map<string, boolean>();
  for (const entry of (payload as { data: unknown[] }).data) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== 'string' || !id) {
      continue;
    }
    const modalities = (entry as { input_modalities?: unknown }).input_modalities;
    const supports = Array.isArray(modalities) && modalities.map(String).includes('image');
    map.set(id, supports);
  }
  return map;
}

export function proxyModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('proxy base URL is empty');
  }
  return `${trimmed}/models`;
}

export async function loadProxyModelImageSupport(
  baseUrl: string,
  apiKey?: string,
): Promise<Map<string, boolean>> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const response = await fetch(proxyModelsUrl(baseUrl), { headers });
  if (!response.ok) {
    throw new Error(`proxy /v1/models returned HTTP ${response.status}`);
  }
  return imageSupportFromProxyModels(await response.json());
}
