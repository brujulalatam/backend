import { describe, expect, it } from 'vitest';
import { extractQuery } from '@/research';
import { fakeClient, startHarness } from '@test/harness';

describe('research-agent requests', () => {
  it('answers ping and rejects unknown methods', async () => {
    const { client } = fakeClient([]);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    h.send({ jsonrpc: '2.0', id: 2, method: 'nope' });
    h.send({ jsonrpc: '2.0', method: 'ping' });
    h.send({ jsonrpc: '2.0', id: null, method: 'ping' });
    await h.close();
    expect(h.output).toEqual([
      { jsonrpc: '2.0', id: 1, result: { status: 'ok', agent: 'research-agent' } },
      { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'method not found: nope' } },
      { jsonrpc: '2.0', id: 0, result: { status: 'ok', agent: 'research-agent' } },
      { jsonrpc: '2.0', id: null, result: { status: 'ok', agent: 'research-agent' } },
    ]);
  });

  it('ignores blank and unparseable lines', async () => {
    const { client } = fakeClient([]);
    const h = startHarness(client);
    h.send('');
    h.send('{not json');
    h.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    await h.close();
    expect(h.output).toHaveLength(1);
    expect(h.output[0]?.id).toBe(3);
  });

  it('requires a query', async () => {
    const { client, calls } = fakeClient([]);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'research', params: { query: '' } });
    await h.close();
    expect(h.output).toEqual([{ jsonrpc: '2.0', id: 1, result: { error: 'query is required' } }]);
    expect(calls).toHaveLength(0);
  });

  it('runs the full research flow through mcp-meta', async () => {
    const { client, calls } = fakeClient(['The summary.']);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 9, method: 'research', params: { message: 'Search the web for: rust async' } });

    const search = await h.answerCall('hebbian.search', {
      result: { results: [{ id: 'n1', content: 'Rust has async/await' }, { id: 'n2', content: 'Tokio' }] },
    });
    expect(search.params).toEqual({ tool: 'hebbian.search', args: { query: 'rust async', top_k: 5 } });
    expect(search.id).toBe(10001);

    const web = await h.answerCall('search.smart_search', {
      result: {
        results: [
          { title: 'Async book', url: 'https://a', snippet: 'Intro' },
          { title: 'Tokio', url: 'https://t', snippet: 'Runtime' },
        ],
      },
    });
    expect(web.params).toEqual({ tool: 'search.smart_search', args: { query: 'rust async' } });

    const ingest = await h.answerCall('hebbian.ingest', { result: { ok: true } });
    expect(ingest.params).toEqual({
      tool: 'hebbian.ingest',
      args: { question: 'rust async', answer: 'The summary.', pulled_ids: ['n1', 'n2'] },
    });

    const response = await h.waitFor((m) => m.id === 9);
    await h.close();

    expect(calls).toEqual([
      {
        model: 'test-model',
        messages: [
          {
            role: 'user',
            content:
              'Research topic: rust async\n\n' +
              '## Prior Knowledge (from memory):\n- Rust has async/await\n- Tokio\n\n' +
              '## Web Search Results:\n- [Async book](https://a): Intro\n- [Tokio](https://t): Runtime\n\n' +
              'Synthesize a comprehensive research summary. Include key facts, cite sources, and identify any gaps in the available information. Be specific and factual.',
          },
        ],
        temperature: 0.3,
        max_tokens: 500,
      },
    ]);
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 9,
      result: {
        query: 'rust async',
        findings: [
          { type: 'prior_knowledge', content: '- Rust has async/await\n- Tokio', source: 'hebbian_knowledge_graph' },
          { type: 'research_summary', content: 'The summary.', source: 'llm_synthesis' },
        ],
        sources: [
          { title: 'Async book', url: 'https://a' },
          { title: 'Tokio', url: 'https://t' },
        ],
        prior_knowledge_used: 2,
      },
    });
  });

  it('falls back to {} on inter-pod errors and timeouts, and uses 800 tokens for deep research', async () => {
    const { client, calls } = fakeClient(['']);
    const h = startHarness(client, 60);
    h.send({ jsonrpc: '2.0', id: 1, method: 'research', params: JSON.stringify({ query: 'x', depth: 'deep' }) });
    await h.answerCall('hebbian.search', { error: { code: -32601, message: 'tool not found' } });
    // search.smart_search is never answered: the 60 ms timeout gives {}.
    const response = await h.waitFor((m) => m.id === 1);
    await h.close();
    expect(calls[0]?.max_tokens).toBe(800);
    expect(calls[0]?.messages[0]?.content).toBe(
      'Research topic: x\n\nSynthesize a comprehensive research summary. Include key facts, cite sources, and identify any gaps in the available information. Be specific and factual.',
    );
    // An empty summary is not stored.
    expect(h.output.filter((m) => m.method === '__mcp_meta_call__')).toHaveLength(2);
    expect(response.result).toEqual({
      query: 'x',
      findings: [{ type: 'research_summary', content: '', source: 'llm_synthesis' }],
      sources: [],
      prior_knowledge_used: 0,
    });
  });

  it('queues requests that arrive during an inter-pod call and answers them afterwards', async () => {
    const { client } = fakeClient(['s']);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'research', params: 'plain text query' });
    await h.waitFor((m) => m.method === '__mcp_meta_call__');
    h.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    await h.answerCall('hebbian.search', { result: {} });
    await h.answerCall('search.smart_search', { result: {} });
    await h.answerCall('hebbian.ingest', { result: {} });
    await h.waitFor((m) => m.id === 2);
    await h.close();
    const order = h.output.filter((m) => m.method === undefined).map((m) => m.id);
    expect(order).toEqual([1, 2]);
    expect((h.output.find((m) => m.id === 1)?.result as Record<string, unknown>).query).toBe('plain text query');
  });

  it('keeps going when stdin closes during an inter-pod call', async () => {
    const { client } = fakeClient(['summary']);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 4, method: 'research', params: { query: 'q' } });
    await h.waitFor((m) => m.method === '__mcp_meta_call__');
    await h.close();
    expect(h.output.at(-1)).toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: {
        query: 'q',
        findings: [{ type: 'research_summary', content: 'summary', source: 'llm_synthesis' }],
        sources: [],
        prior_knowledge_used: 0,
      },
    });
  });

  it('reports model and type errors as -32000', async () => {
    const { client } = fakeClient([new Error('Connection error.')]);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'research', params: { query: 'q' } });
    await h.answerCall('hebbian.search', { result: { results: ['not a dict'] } });
    await h.waitFor((m) => m.id === 1);
    h.send({ jsonrpc: '2.0', id: 2, method: 'research', params: { query: 'q' } });
    await h.answerCall('hebbian.search', { result: {} });
    await h.answerCall('search.smart_search', { result: {} });
    await h.waitFor((m) => m.id === 2);
    h.send({ jsonrpc: '2.0', id: 3, method: 'research', params: [1] });
    await h.close();
    expect(h.output.filter((m) => m.method === undefined)).toEqual([
      { jsonrpc: '2.0', id: 1, error: { code: -32000, message: "'str' object has no attribute 'get'" } },
      { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Connection error.' } },
      { jsonrpc: '2.0', id: 3, error: { code: -32000, message: "'list' object has no attribute 'get'" } },
    ]);
  });
});

describe('extractQuery', () => {
  it('strips action prefixes like the original', () => {
    expect(extractQuery('Search the web for: rust')).toBe('rust');
    expect(extractQuery('Tell me about: cats about: dogs')).toBe('cats about: dogs');
    expect(extractQuery('Research: quantum')).toBe('quantum');
    expect(extractQuery('ANALYZE:  markets ')).toBe('markets');
    expect(extractQuery('plain')).toBe('plain');
    expect(() => extractQuery(5)).toThrow("argument of type 'int' is not iterable");
    expect(() => extractQuery(['a'])).toThrow("'list' object has no attribute 'lower'");
  });
});
