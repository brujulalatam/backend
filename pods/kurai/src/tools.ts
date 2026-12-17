/**
 * Kurai pod: web search, image search and news via the Kurai re-ranking engine. Translates JSON-RPC 2.0
 * calls into GET requests against a running Kurai instance.
 */

import {
  assertHashable,
  isDict,
  pyContains,
  pyGet,
  pyIter,
  pyLenOf,
  pyRound,
  pyStr,
  pyStrSlice,
  pyTruthy,
  pyTypeName,
  pyUrlencode,
  PyValueError,
  type Dict,
} from '@/py';

export interface KuraiConfig {
  kuraiUrl: string;
  fetch: typeof fetch;
  /** Per-request timeout in milliseconds (urllib's timeout=25). */
  timeoutMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): KuraiConfig {
  return { kuraiUrl: env.KURAI_URL ?? 'http://localhost:8080', fetch: globalThis.fetch, timeoutMs: 25_000 };
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function reasonOf(error: unknown): string {
  if (isTimeout(error)) return 'timed out';
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return cause.message;
    return error.message;
  }
  return String(error);
}

/** Makes a GET request to the Kurai HTTP API; failures come back as `{"error": ...}`. */
export async function kuraiGet(config: KuraiConfig, path: string, params: Dict | null = null): Promise<unknown> {
  let url = config.kuraiUrl.replace(/\/+$/, '') + path;
  if (params && pyTruthy(params)) {
    // Filter out None values.
    const filtered = Object.entries(params).filter(([, value]) => value !== null && value !== undefined);
    if (filtered.length > 0) url += `?${pyUrlencode(filtered)}`;
  }

  let response: Response;
  try {
    response = await config.fetch(url, { signal: AbortSignal.timeout(config.timeoutMs) });
  } catch (error) {
    return { error: `Kurai connection failed: ${reasonOf(error)}` };
  }

  try {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!response.ok) {
      const body = new TextDecoder('utf-8').decode(bytes);
      return { error: `Kurai HTTP ${response.status}: ${pyStrSlice(body, 500)}` };
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    return { error: `Kurai request failed: ${isTimeout(error) ? 'timed out' : reasonOf(error)}` };
  }
}

/** `round(value, 3)` for whatever the upstream returned. */
function roundScore(value: unknown): unknown {
  if (typeof value === 'number') return Number.isInteger(value) ? value : pyRound(value, 3);
  if (typeof value === 'boolean') return value ? 1 : 0;
  throw new TypeError(`type ${pyTypeName(value)} doesn't define __round__ method`);
}

function requireQuery(params: unknown): unknown {
  const query = pyGet(params, 'query', null);
  if (!pyTruthy(query)) throw new PyValueError('query is required');
  return query;
}

/** Searches the web via Kurai's /search endpoint. */
export async function webSearch(config: KuraiConfig, params: unknown): Promise<unknown> {
  const query = requireQuery(params);
  const apiParams: Dict = { q: query };
  if (pyContains(params, 'page')) apiParams.page = (params as Dict).page;
  if (pyContains(params, 'category')) apiParams.category = (params as Dict).category;

  const result = await kuraiGet(config, '/search', apiParams);

  // Simplify the response for LLM consumption.
  if (pyContains(result, 'error')) return result;

  const simplified: Dict[] = [];
  for (const item of pyIter(pyGet(result, 'results', []))) {
    const entry: Dict = {
      title: pyGet(item, 'title', ''),
      url: pyGet(item, 'url', ''),
      snippet: pyGet(item, 'snippet', ''),
    };
    if (pyTruthy(pyGet(item, 'badges', null))) entry.badges = (item as Dict).badges;
    if (pyTruthy(pyGet(item, 'adjusted_score', null))) entry.score = roundScore((item as Dict).adjusted_score);
    simplified.push(entry);
  }

  const meta = pyGet(result, 'meta', {});
  return {
    query: pyGet(result, 'query', query),
    results: simplified,
    total: pyGet(meta, 'total', pyLenOf(simplified)),
    page: pyGet(pyGet(result, 'meta', {}), 'page', 1),
  };
}

/** Searches for images via Kurai's /images endpoint. */
export async function imageSearch(config: KuraiConfig, params: unknown): Promise<unknown> {
  const query = requireQuery(params);
  const apiParams: Dict = { q: query };
  if (pyContains(params, 'safesearch')) apiParams.safesearch = (params as Dict).safesearch;
  if (pyContains(params, 'size')) apiParams.size = (params as Dict).size;
  return kuraiGet(config, '/images', apiParams);
}

/** Searches news via Kurai's /news endpoint. */
export async function newsSearch(config: KuraiConfig, params: unknown): Promise<unknown> {
  const query = requireQuery(params);
  const apiParams: Dict = { q: query };
  if (pyContains(params, 'time_range')) apiParams.time_range = (params as Dict).time_range;
  if (pyContains(params, 'cluster')) apiParams.cluster = pyStr((params as Dict).cluster).toLowerCase();
  return kuraiGet(config, '/news', apiParams);
}

/** Gets trending news stories via Kurai's /news/trending endpoint. */
export async function trendingNews(config: KuraiConfig, _params: unknown): Promise<unknown> {
  return kuraiGet(config, '/news/trending');
}

/** Health check that also verifies Kurai connectivity. */
export async function ping(config: KuraiConfig, _params: unknown): Promise<unknown> {
  const health = await kuraiGet(config, '/health');
  if (pyContains(health, 'error')) {
    return { status: 'degraded', pod: 'kurai', upstream: pyGetItem(health, 'error') };
  }
  return { status: 'ok', pod: 'kurai', upstream: pyGet(health, 'status', 'unknown') };
}

/** `container["key"]`. */
function pyGetItem(container: unknown, key: string): unknown {
  if (isDict(container)) {
    if (!Object.hasOwn(container, key)) throw new Error(`'${key}'`);
    return container[key];
  }
  if (Array.isArray(container)) throw new TypeError('list indices must be integers or slices, not str');
  if (typeof container === 'string') throw new TypeError('string indices must be integers, not \'str\'');
  throw new TypeError(`'${pyTypeName(container)}' object is not subscriptable`);
}

export async function shutdown(_config: KuraiConfig, _params: unknown): Promise<unknown> {
  return { status: 'shutting_down' };
}

type Tool = (config: KuraiConfig, params: unknown) => Promise<unknown>;

export const TOOLS = new Map<string, Tool>([
  ['web_search', webSearch],
  ['image_search', imageSearch],
  ['news_search', newsSearch],
  ['trending_news', trendingNews],
  ['ping', ping],
  ['shutdown', shutdown],
]);

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * Dispatches one request. Throws (ending the process, as the uncaught Python exception did) only when the
 * request itself is not an object or the method is not hashable.
 */
export async function handleRequest(config: KuraiConfig, request: unknown): Promise<JsonRpcResponse> {
  const method = pyGet(request, 'method', null);
  const params = pyGet(request, 'params', {});
  const requestId = pyGet(request, 'id', null);

  assertHashable(method);
  const tool = typeof method === 'string' ? TOOLS.get(method) : undefined;
  if (!tool) {
    return { jsonrpc: '2.0', id: requestId, error: { code: -32601, message: `Method not found: ${pyStr(method)}` } };
  }

  try {
    return { jsonrpc: '2.0', id: requestId, result: await tool(config, params) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { jsonrpc: '2.0', id: requestId, error: { code: error instanceof PyValueError ? -32602 : -32000, message } };
  }
}
