/**
 * Search supervisor: smart search with an embedding-based quality gate. Searches kurai first, embeds the
 * query and the result snippets, and falls back to Tavily when the average cosine similarity is below the
 * threshold.
 */

import {
  isDict,
  pyContains,
  pyFloatRepr,
  pyFormatFixed,
  pyGet,
  pyIter,
  pyLenOf,
  pyParseFloat,
  pyRound,
  pySliceSeq,
  pyStrip,
  pySum,
  pyTruthy,
  pyTypeName,
  type Dict,
} from '@/py';

export interface SearchConfig {
  tavilyKey: string;
  embeddingUrl: string;
  mcpUrl: string;
  qualityThreshold: number;
  fetch: typeof fetch;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SearchConfig {
  return {
    tavilyKey: env.TAVILY_API_KEY ?? '',
    embeddingUrl: env.EMBEDDING_URL ?? 'http://localhost:1234/v1',
    mcpUrl: env.MCP_META_URL ?? 'http://127.0.0.1:9876',
    qualityThreshold: pyParseFloat(env.SEARCH_QUALITY_THRESHOLD ?? '0.5'),
    fetch: globalThis.fetch,
  };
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

/** Simple JSON POST (urllib.request semantics: non-2xx raises `HTTP Error <code>: <reason>`). */
export async function httpPost(
  config: SearchConfig,
  url: string,
  payload: unknown,
  timeoutSeconds = 15,
  headers: Record<string, string> = {},
): Promise<unknown> {
  let response: Response;
  try {
    response = await config.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
  } catch (error) {
    throw new Error(`<urlopen error ${reasonOf(error)}>`, { cause: error });
  }
  if (!response.ok) throw new Error(`HTTP Error ${response.status}: ${response.statusText}`);
  try {
    return JSON.parse(await response.text());
  } catch (error) {
    if (isTimeout(error)) throw new Error('timed out', { cause: error });
    throw error;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Calls a tool through mcp-meta's HTTP API (no API key, as in the original pod). */
export async function callMcp(config: SearchConfig, tool: string, args: Dict): Promise<unknown> {
  try {
    const result = await httpPost(config, `${config.mcpUrl}/v1/execute`, { tool, arguments: args }, 25);
    return pyGet(result, 'result', result);
  } catch (error) {
    return { error: errorText(error) };
  }
}

/** Embeds one or more texts via the embeddings endpoint; any failure yields []. */
export async function embed(config: SearchConfig, texts: string | string[]): Promise<unknown[]> {
  try {
    const result = await httpPost(
      config,
      `${config.embeddingUrl}/embeddings`,
      { model: 'text-embedding-qwen3-embedding-0.6b', input: Array.isArray(texts) ? texts : [texts] },
      10,
    );
    return pyIter(pyGet(result, 'data', [])).map((item) => {
      if (!isDict(item) || !Object.hasOwn(item, 'embedding')) throw new Error('embedding missing');
      return item.embedding;
    });
  } catch {
    return [];
  }
}

/** Cosine similarity between two vectors. */
export function cosineSim(a: unknown, b: unknown): number {
  if (!Array.isArray(a)) throw new TypeError(`object of type '${pyTypeName(a)}' has no len()`);
  if (!Array.isArray(b)) throw new TypeError(`object of type '${pyTypeName(b)}' has no len()`);
  if (a.length !== b.length || a.length === 0) return 0.0;
  const x = a as number[];
  const y = b as number[];
  const dot = pySum(x.map((value, index) => value * y[index]));
  const normA = Math.sqrt(pySum(x.map((value) => value * value)));
  const normB = Math.sqrt(pySum(y.map((value) => value * value)));
  if (normA === 0 || normB === 0) return 0.0;
  return dot / (normA * normB);
}

/** Searches via the kurai pod. */
export async function searchKurai(config: SearchConfig, query: string, topK: unknown = 5): Promise<unknown> {
  const result = await callMcp(config, 'kurai.web_search', { query });
  if (isDict(result) && !Object.hasOwn(result, 'error')) {
    return pySliceSeq(pyGet(result, 'results', []), topK);
  }
  return [];
}

/** Searches via the Tavily API, normalised to kurai's result shape. */
export async function searchTavily(config: SearchConfig, query: string, topK: unknown = 5): Promise<Dict[]> {
  if (!config.tavilyKey) return [];
  try {
    const result = await httpPost(
      config,
      'https://api.tavily.com/search',
      { api_key: config.tavilyKey, query, max_results: topK, include_answer: false },
      15,
    );
    return pyIter(pyGet(result, 'results', [])).map((item) => ({
      title: pyGet(item, 'title', ''),
      url: pyGet(item, 'url', ''),
      snippet: pyGet(item, 'content', ''),
      score: pyGet(item, 'score', 0),
    }));
  } catch (error) {
    return [{ error: errorText(error) }];
  }
}

/** Embeds the query and the snippets and returns their average cosine similarity. */
export async function evaluateQuality(config: SearchConfig, query: string, results: unknown): Promise<number> {
  if (!pyTruthy(results)) return 0.0;

  const snippets: unknown[] = [];
  for (const item of pyIter(pySliceSeq(results, 5))) {
    if (pyTruthy(pyGet(item, 'snippet', null)) || pyTruthy(pyGet(item, 'title', null))) {
      snippets.push(pyGet(item, 'snippet', pyGet(item, 'title', '')));
    }
  }
  if (snippets.length === 0) return 0.0;

  // Batch embed: query + all snippets in one call.
  const vectors = await embed(config, [query, ...(snippets as string[])]);
  if (vectors.length < 2) {
    // Embedding failed: assume quality is OK to avoid unnecessary Tavily calls.
    return 1.0;
  }

  const [queryVector, ...snippetVectors] = vectors;
  const similarities = snippetVectors.map((vector) => cosineSim(queryVector, vector));
  return similarities.length > 0 ? pySum(similarities) / similarities.length : 0.0;
}

/** Strips action prefixes from queries like 'Search the web for: X'. */
export function extractQuery(raw: unknown): unknown {
  for (const separator of [' for: ', ' about: ', ' on: ', ' in: ']) {
    if (pyContains(raw, separator)) {
      if (typeof raw !== 'string') throw new TypeError(`'${pyTypeName(raw)}' object has no attribute 'split'`);
      return pyStrip(raw.slice(raw.indexOf(separator) + separator.length));
    }
  }
  if (typeof raw !== 'string') throw new TypeError(`'${pyTypeName(raw)}' object has no attribute 'lower'`);
  const lower = raw.toLowerCase();
  if (lower.startsWith('search:') || lower.startsWith('research:') || lower.startsWith('analyze:')) {
    return pyStrip(raw.slice(raw.indexOf(':') + 1));
  }
  return raw;
}

export async function handleSmartSearch(config: SearchConfig, params: unknown): Promise<Dict> {
  const raw = pyGet(params, 'query', pyGet(params, 'message', ''));
  if (!pyTruthy(raw)) return { error: 'query is required' };
  const query = extractQuery(raw) as string;

  const topK = pyGet(params, 'top_k', 5);

  // Step 1: search kurai.
  const kuraiResults = await searchKurai(config, query, topK);

  // Step 2: evaluate quality via embeddings.
  const avgSim = await evaluateQuality(config, query, kuraiResults);

  // Step 3: decide.
  if (pyTruthy(kuraiResults) && avgSim >= config.qualityThreshold) {
    return {
      query,
      results: kuraiResults,
      backend: 'kurai',
      quality_score: pyRound(avgSim, 3),
      total: pyLenOf(kuraiResults),
    };
  }

  // Step 4: fall back to Tavily.
  const tavilyResults = await searchTavily(config, query, topK);
  if (tavilyResults.length > 0 && !tavilyResults.some((item) => pyContains(item, 'error'))) {
    return {
      query,
      results: tavilyResults,
      backend: 'tavily',
      quality_score: pyRound(avgSim, 3),
      kurai_rejected_reason: `avg_similarity=${pyFormatFixed(avgSim, 3)} < ${pyFloatRepr(config.qualityThreshold)}`,
      total: tavilyResults.length,
    };
  }

  // Both failed: return whatever kurai had (better than nothing).
  return {
    query,
    results: kuraiResults,
    backend: 'kurai_fallback',
    quality_score: pyRound(avgSim, 3),
    tavily_error: 'tavily unavailable or returned no results',
    total: pyLenOf(kuraiResults),
  };
}
