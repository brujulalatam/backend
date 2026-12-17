import { describe, expect, it } from 'vitest';

import { processLine } from '@/pod';
import {
  callMcp,
  cosineSim,
  embed,
  evaluateQuality,
  extractQuery,
  handleSmartSearch,
  loadConfig,
  searchKurai,
  searchTavily,
  type SearchConfig,
} from '@/search';

interface Call {
  url: string;
  body: unknown;
}

type Route = (url: URL, body: Record<string, unknown>) => Response | Promise<Response>;

const json = (body: unknown, status = 200, statusText = ''): Response =>
  new Response(JSON.stringify(body), { status, statusText, headers: { 'Content-Type': 'application/json' } });

function fakeConfig(route: Route, overrides: Partial<SearchConfig> = {}): SearchConfig & { calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body ?? 'null'));
    calls.push({ url: url.href, body });
    return route(url, body);
  }) as typeof fetch;
  return {
    tavilyKey: '',
    embeddingUrl: 'http://embed.test/v1',
    mcpUrl: 'http://mcp.test',
    qualityThreshold: 0.5,
    fetch: fetchImpl,
    calls,
    ...overrides,
  };
}

/** Kurai results as mcp-meta's /v1/execute returns them for `kurai.web_search`. */
function kuraiExecute(query: string, snippets: string[]): Response {
  return json({
    result: { query, results: snippets.map((snippet, i) => ({ title: `T${i}`, url: `https://e/${i}`, snippet })), total: snippets.length, page: 1 },
    durationMs: 1,
    requestId: 'r',
  });
}

/** Embeddings where texts containing "far" point away from the query. */
function embeddings(body: Record<string, unknown>): Response {
  const input = body.input as string[];
  return json({ data: input.map((text, index) => ({ index, embedding: text.includes('far') ? [0, 1] : [1, 0.1] })) });
}

describe('loadConfig', () => {
  it('reads the env with the original defaults', () => {
    const config = loadConfig({});
    expect(config).toMatchObject({ tavilyKey: '', embeddingUrl: 'http://localhost:1234/v1', mcpUrl: 'http://127.0.0.1:9876', qualityThreshold: 0.5 });
    expect(loadConfig({ SEARCH_QUALITY_THRESHOLD: ' 0.75 ', TAVILY_API_KEY: 'k' })).toMatchObject({ qualityThreshold: 0.75, tavilyKey: 'k' });
  });

  it('fails at startup on an invalid threshold, like float() did', () => {
    expect(() => loadConfig({ SEARCH_QUALITY_THRESHOLD: 'abc' })).toThrow("could not convert string to float: 'abc'");
  });
});

describe('extractQuery', () => {
  it('strips action prefixes', () => {
    expect(extractQuery('Search the web for: rust memory ')).toBe('rust memory');
    expect(extractQuery('Tell me about: tea about: cats')).toBe('tea about: cats');
    expect(extractQuery('ANALYZE:   spaced   ')).toBe('spaced');
    expect(extractQuery('research:x')).toBe('x');
    expect(extractQuery('plain query')).toBe('plain query');
  });

  it('raises Python errors for non-string queries', () => {
    expect(() => extractQuery(5)).toThrow("argument of type 'int' is not iterable");
    expect(() => extractQuery(['a'])).toThrow("'list' object has no attribute 'lower'");
  });
});

describe('cosineSim', () => {
  it('computes cosine similarity and guards degenerate vectors', () => {
    expect(cosineSim([1, 0], [1, 0])).toBe(1);
    expect(cosineSim([1, 0], [0, 1])).toBe(0);
    expect(cosineSim([1, 2], [1])).toBe(0);
    expect(cosineSim([], [])).toBe(0);
    expect(cosineSim([0, 0], [1, 1])).toBe(0);
    expect(cosineSim([3, 4], [4, 3])).toBeCloseTo(0.96, 10);
  });
});

describe('callMcp', () => {
  it('returns the tool result, or the whole body when there is none', async () => {
    const ok = fakeConfig(() => json({ result: { a: 1 }, durationMs: 1, requestId: 'r' }));
    await expect(callMcp(ok, 'kurai.web_search', { query: 'q' })).resolves.toEqual({ a: 1 });
    expect(ok.calls).toEqual([{ url: 'http://mcp.test/v1/execute', body: { tool: 'kurai.web_search', arguments: { query: 'q' } } }]);

    const failed = fakeConfig(() => json({ error: 'tool not found: x', durationMs: 0, requestId: 'r' }));
    await expect(callMcp(failed, 'x', {})).resolves.toEqual({ error: 'tool not found: x', durationMs: 0, requestId: 'r' });
  });

  it('turns HTTP and network failures into {"error": ...}', async () => {
    const unauthorized = fakeConfig(() => json({ error: 'unauthorized: missing API key' }, 401, 'Unauthorized'));
    await expect(callMcp(unauthorized, 'x', {})).resolves.toEqual({ error: 'HTTP Error 401: Unauthorized' });

    const refused = fakeConfig(() => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:9876') });
    });
    await expect(callMcp(refused, 'x', {})).resolves.toEqual({ error: '<urlopen error connect ECONNREFUSED 127.0.0.1:9876>' });
  });
});

describe('embed', () => {
  it('posts the qwen3 embedding model and returns the vectors', async () => {
    const config = fakeConfig((_url, body) => embeddings(body));
    await expect(embed(config, 'one')).resolves.toEqual([[1, 0.1]]);
    expect(config.calls[0]).toEqual({ url: 'http://embed.test/v1/embeddings', body: { model: 'text-embedding-qwen3-embedding-0.6b', input: ['one'] } });
  });

  it('returns [] on any failure', async () => {
    await expect(embed(fakeConfig(() => json({}, 500, 'Internal Server Error')), ['a'])).resolves.toEqual([]);
    await expect(embed(fakeConfig(() => json({ data: [{ nope: 1 }] })), ['a'])).resolves.toEqual([]);
  });
});

describe('searchKurai and searchTavily', () => {
  it('slices kurai results to top_k and drops errors', async () => {
    const config = fakeConfig(() => kuraiExecute('q', ['a', 'b', 'c']));
    await expect(searchKurai(config, 'q', 2)).resolves.toHaveLength(2);
    await expect(searchKurai(fakeConfig(() => json({ result: { error: 'Kurai HTTP 500' } })), 'q')).resolves.toEqual([]);
    await expect(searchKurai(config, 'q', 'a')).rejects.toThrow('slice indices must be integers or None or have an __index__ method');
    // Python 3.12+: slicing a dict is a key lookup that raises KeyError(slice(None, 5, None)).
    await expect(searchKurai(fakeConfig(() => json({ result: { results: { a: 1 } } })), 'q')).rejects.toThrow('slice(None, 5, None)');
  });

  it('skips Tavily without a key and normalizes its results', async () => {
    const none = fakeConfig(() => json({}));
    await expect(searchTavily(none, 'q')).resolves.toEqual([]);
    expect(none.calls).toEqual([]);

    const config = fakeConfig(() => json({ results: [{ title: 'T', url: 'u', content: 'c', score: 0.9 }, { title: 'Bare' }] }), { tavilyKey: 'tv-key' });
    await expect(searchTavily(config, 'q', 3)).resolves.toEqual([
      { title: 'T', url: 'u', snippet: 'c', score: 0.9 },
      { title: 'Bare', url: '', snippet: '', score: 0 },
    ]);
    expect(config.calls[0]).toEqual({
      url: 'https://api.tavily.com/search',
      body: { api_key: 'tv-key', query: 'q', max_results: 3, include_answer: false },
    });

    const failing = fakeConfig(() => json({}, 429, 'Too Many Requests'), { tavilyKey: 'k' });
    await expect(searchTavily(failing, 'q')).resolves.toEqual([{ error: 'HTTP Error 429: Too Many Requests' }]);
  });
});

describe('evaluateQuality', () => {
  it('returns 0 without results or snippets and 1 when embedding fails', async () => {
    const config = fakeConfig(() => json({}, 500, 'Internal Server Error'));
    await expect(evaluateQuality(config, 'q', [])).resolves.toBe(0);
    await expect(evaluateQuality(config, 'q', [{ url: 'u' }])).resolves.toBe(0);
    await expect(evaluateQuality(config, 'q', [{ snippet: 's' }])).resolves.toBe(1);
  });

  it('averages the similarity of the first five snippets (title when the snippet key is missing)', async () => {
    const config = fakeConfig((_url, body) => embeddings(body));
    const results = [{ snippet: 'near' }, { title: 'far title' }, { snippet: '', title: 'skipped? no: empty snippet kept' }];
    const score = await evaluateQuality(config, 'query', results);
    const near = cosineSim([1, 0.1], [1, 0.1]);
    const far = cosineSim([1, 0.1], [0, 1]);
    expect(score).toBeCloseTo((near + far + near) / 3, 12);
    expect(config.calls[0].body).toEqual({ model: 'text-embedding-qwen3-embedding-0.6b', input: ['query', 'near', 'far title', ''] });
  });
});

describe('handleSmartSearch', () => {
  const route =
    (snippets: string[]): Route =>
    (url, body) => {
      if (url.pathname === '/v1/execute') return kuraiExecute((body.arguments as { query: string }).query, snippets);
      if (url.pathname === '/v1/embeddings') return embeddings(body);
      return json({ results: [{ title: 'Tv', url: 'https://tv', content: 'tavily text', score: 0.8 }] });
    };

  it('requires a query', async () => {
    await expect(handleSmartSearch(fakeConfig(route([])), {})).resolves.toEqual({ error: 'query is required' });
  });

  it('keeps kurai results above the quality threshold', async () => {
    const config = fakeConfig(route(['near one', 'near two', 'near three']));
    await expect(handleSmartSearch(config, { message: 'Search the web for: rust', top_k: 2 })).resolves.toEqual({
      query: 'rust',
      results: [
        { title: 'T0', url: 'https://e/0', snippet: 'near one' },
        { title: 'T1', url: 'https://e/1', snippet: 'near two' },
      ],
      backend: 'kurai',
      quality_score: 1,
      total: 2,
    });
  });

  it('falls back to Tavily when kurai results look irrelevant', async () => {
    const config = fakeConfig(route(['far away', 'far off']), { tavilyKey: 'k' });
    const result = await handleSmartSearch(config, { query: 'rust' });
    expect(result).toMatchObject({
      query: 'rust',
      results: [{ title: 'Tv', url: 'https://tv', snippet: 'tavily text', score: 0.8 }],
      backend: 'tavily',
      total: 1,
    });
    const avg = cosineSim([1, 0.1], [0, 1]);
    expect(result.quality_score).toBeCloseTo(avg, 3);
    expect(result.kurai_rejected_reason).toBe(`avg_similarity=${avg.toFixed(3)} < 0.5`);
  });

  it('returns the kurai results when Tavily is unavailable', async () => {
    const config = fakeConfig(route(['far away']));
    await expect(handleSmartSearch(config, { query: 'rust' })).resolves.toMatchObject({
      backend: 'kurai_fallback',
      tavily_error: 'tavily unavailable or returned no results',
      total: 1,
    });
  });
});

describe('processLine', () => {
  const config = fakeConfig(() => json({}, 500, 'Internal Server Error'), { tavilyKey: 'k', embeddingUrl: 'http://e' });

  it('answers ping', async () => {
    await expect(processLine(config, '{"jsonrpc":"2.0","id":1,"method":"ping"}')).resolves.toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { status: 'ok', agent: 'search-supervisor', tavily_configured: true, embedding_url: 'http://e' },
    });
  });

  it('ignores blank and non-JSON lines and defaults the id to 0', async () => {
    await expect(processLine(config, '')).resolves.toBeNull();
    await expect(processLine(config, 'garbage')).resolves.toBeNull();
    await expect(processLine(config, '{"method":"shutdown"}')).resolves.toEqual({
      jsonrpc: '2.0',
      id: 0,
      error: { code: -32601, message: 'method not found: shutdown' },
    });
  });

  it('decodes string params, falling back to {"message": ...}', async () => {
    await expect(processLine(config, JSON.stringify({ id: 2, method: 'smart_search', params: '{"top_k": 1}' }))).resolves.toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { error: 'query is required' },
    });
    await expect(processLine(config, JSON.stringify({ id: 3, method: 'smart_search', params: '"just a string"' }))).resolves.toEqual({
      jsonrpc: '2.0',
      id: 3,
      error: { code: -32000, message: "'str' object has no attribute 'get'" },
    });
  });

  it('throws for a request that is not an object (the Python pod crashed)', async () => {
    await expect(processLine(config, '[1, 2]')).rejects.toThrow("'list' object has no attribute 'get'");
  });
});
