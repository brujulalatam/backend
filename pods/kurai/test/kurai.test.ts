import { describe, expect, it } from 'vitest';

import { PARSE_ERROR_RESPONSE, processLine } from '@/pod';
import {
  handleRequest,
  imageSearch,
  kuraiGet,
  loadConfig,
  newsSearch,
  ping,
  trendingNews,
  webSearch,
  type KuraiConfig,
} from '@/tools';

type Route = (url: URL) => Response | Promise<Response>;

/** A config whose fetch records every URL and answers through `route`. */
function fakeConfig(route: Route, kuraiUrl = 'http://kurai.test/'): KuraiConfig & { urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url.pathname + url.search);
    return route(url);
  }) as typeof fetch;
  return { kuraiUrl, fetch: fetchImpl, timeoutMs: 1000, urls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('loadConfig', () => {
  it('defaults KURAI_URL to http://localhost:8080', () => {
    expect(loadConfig({}).kuraiUrl).toBe('http://localhost:8080');
    expect(loadConfig({ KURAI_URL: 'http://k:1' }).kuraiUrl).toBe('http://k:1');
    expect(loadConfig({}).timeoutMs).toBe(25_000);
  });
});

describe('kuraiGet', () => {
  it('trims trailing slashes, drops None params and urlencodes like Python', async () => {
    const config = fakeConfig(() => json({ ok: true }));
    await expect(kuraiGet(config, '/search', { q: 'a b&c/ü', page: null, flag: true, n: 2.5 })).resolves.toEqual({ ok: true });
    expect(config.urls).toEqual(['/search?q=a+b%26c%2F%C3%BC&flag=True&n=2.5']);
  });

  it('omits the query string when every param is None', async () => {
    const config = fakeConfig(() => json({}));
    await kuraiGet(config, '/news', { q: null });
    await kuraiGet(config, '/news/trending');
    expect(config.urls).toEqual(['/news', '/news/trending']);
  });

  it('reports HTTP errors with the first 500 characters of the body', async () => {
    const config = fakeConfig(() => new Response('x'.repeat(600), { status: 503 }));
    await expect(kuraiGet(config, '/search', { q: 'a' })).resolves.toEqual({ error: `Kurai HTTP 503: ${'x'.repeat(500)}` });
  });

  it('reports connection failures and bad JSON as errors', async () => {
    const refused = fakeConfig(() => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:8080') });
    });
    await expect(kuraiGet(refused, '/health')).resolves.toEqual({ error: 'Kurai connection failed: connect ECONNREFUSED 127.0.0.1:8080' });

    const timeout = fakeConfig(() => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    await expect(kuraiGet(timeout, '/health')).resolves.toEqual({ error: 'Kurai connection failed: timed out' });

    const garbage = fakeConfig(() => new Response('not json', { status: 200 }));
    const result = (await kuraiGet(garbage, '/health')) as { error: string };
    expect(result.error).toMatch(/^Kurai request failed: /);
  });
});

describe('webSearch', () => {
  it('simplifies results for LLM consumption', async () => {
    const config = fakeConfig(() =>
      json({
        query: 'rust',
        results: [
          { title: 'A', url: 'https://a', snippet: 'sa', badges: ['docs'], adjusted_score: 0.123456 },
          { title: 'B', adjusted_score: 0.0, badges: [] },
          { title: 'C', url: 'https://c', snippet: 'sc', adjusted_score: 2 },
        ],
        meta: { total: 42, page: 3 },
      }),
    );
    await expect(webSearch(config, { query: 'rust', page: 3, category: 'tech' })).resolves.toEqual({
      query: 'rust',
      results: [
        { title: 'A', url: 'https://a', snippet: 'sa', badges: ['docs'], score: 0.123 },
        { title: 'B', url: '', snippet: '' },
        { title: 'C', url: 'https://c', snippet: 'sc', score: 2 },
      ],
      total: 42,
      page: 3,
    });
    expect(config.urls).toEqual(['/search?q=rust&page=3&category=tech']);
  });

  it('falls back to the query, the result count and page 1 without meta', async () => {
    const config = fakeConfig(() => json({ results: [{ title: 'only' }] }));
    await expect(webSearch(config, { query: 'q' })).resolves.toEqual({
      query: 'q',
      results: [{ title: 'only', url: '', snippet: '' }],
      total: 1,
      page: 1,
    });
  });

  it('passes upstream errors through unchanged', async () => {
    const config = fakeConfig(() => new Response('boom', { status: 500 }));
    await expect(webSearch(config, { query: 'q' })).resolves.toEqual({ error: 'Kurai HTTP 500: boom' });
  });

  it('requires a query', async () => {
    const config = fakeConfig(() => json({}));
    await expect(webSearch(config, {})).rejects.toThrow('query is required');
    await expect(webSearch(config, { query: '' })).rejects.toThrow('query is required');
    expect(config.urls).toEqual([]);
  });
});

describe('image, news and trending', () => {
  it('forwards only the supported params', async () => {
    const config = fakeConfig(() => json({ ok: 1 }));
    await imageSearch(config, { query: 'cats', safesearch: 0, size: 'large', other: 'x' });
    await newsSearch(config, { query: 'ai', time_range: 'day', cluster: true });
    await newsSearch(config, { query: 'ai', cluster: null });
    await trendingNews(config, {});
    expect(config.urls).toEqual([
      '/images?q=cats&safesearch=0&size=large',
      '/news?q=ai&time_range=day&cluster=true',
      '/news?q=ai&cluster=none',
      '/news/trending',
    ]);
  });
});

describe('ping', () => {
  it('reports the upstream health', async () => {
    await expect(ping(fakeConfig(() => json({ status: 'healthy' })), {})).resolves.toEqual({ status: 'ok', pod: 'kurai', upstream: 'healthy' });
    await expect(ping(fakeConfig(() => json({})), {})).resolves.toEqual({ status: 'ok', pod: 'kurai', upstream: 'unknown' });
    await expect(ping(fakeConfig(() => new Response('down', { status: 502 })), {})).resolves.toEqual({
      status: 'degraded',
      pod: 'kurai',
      upstream: 'Kurai HTTP 502: down',
    });
  });
});

describe('handleRequest', () => {
  const config = fakeConfig(() => json({ results: [] }));

  it('maps ValueError to -32602 and other errors to -32000', async () => {
    await expect(handleRequest(config, { jsonrpc: '2.0', id: 1, method: 'web_search', params: {} })).resolves.toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: 'query is required' },
    });
    await expect(handleRequest(config, { id: 2, method: 'web_search', params: null })).resolves.toEqual({
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32000, message: "'NoneType' object has no attribute 'get'" },
    });
  });

  it('answers unknown methods with -32601', async () => {
    await expect(handleRequest(config, { id: 3, method: 'nope' })).resolves.toEqual({
      jsonrpc: '2.0',
      id: 3,
      error: { code: -32601, message: 'Method not found: nope' },
    });
    await expect(handleRequest(config, {})).resolves.toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32601, message: 'Method not found: None' },
    });
  });

  it('throws (crashing the pod, as in Python) for non-object requests and unhashable methods', async () => {
    await expect(handleRequest(config, [1])).rejects.toThrow("'list' object has no attribute 'get'");
    await expect(handleRequest(config, { method: ['x'] })).rejects.toThrow("unhashable type: 'list'");
  });
});

describe('processLine', () => {
  const config = fakeConfig(() => json({ status: 'healthy' }));

  it('skips blank lines and answers parse errors', async () => {
    await expect(processLine(config, '   ')).resolves.toBeNull();
    await expect(processLine(config, '{nope')).resolves.toEqual({ response: PARSE_ERROR_RESPONSE, exit: false });
  });

  it('exits right after answering shutdown', async () => {
    await expect(processLine(config, '{"jsonrpc":"2.0","id":9,"method":"shutdown"}')).resolves.toEqual({
      response: { jsonrpc: '2.0', id: 9, result: { status: 'shutting_down' } },
      exit: true,
    });
    await expect(processLine(config, '{"jsonrpc":"2.0","id":10,"method":"ping"}')).resolves.toEqual({
      response: { jsonrpc: '2.0', id: 10, result: { status: 'ok', pod: 'kurai', upstream: 'healthy' } },
      exit: false,
    });
  });
});
