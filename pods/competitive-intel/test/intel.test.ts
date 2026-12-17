import { describe, expect, it } from 'vitest';
import { fakeClient, startHarness } from '@test/harness';

describe('competitive-intel requests', () => {
  it('answers ping and rejects unknown methods', async () => {
    const { client } = fakeClient([]);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    h.send({ jsonrpc: '2.0', id: 2, method: 'research' });
    await h.close();
    expect(h.output).toEqual([
      { jsonrpc: '2.0', id: 1, result: { status: 'ok', agent: 'competitive-intel' } },
      { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'method not found: research' } },
    ]);
  });

  it('requires a target', async () => {
    const { client } = fakeClient([]);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'intel', params: {} });
    await h.close();
    expect(h.output).toEqual([{ jsonrpc: '2.0', id: 1, result: { error: 'target company/product is required' } }]);
  });

  it('gathers prior intel, web and news, then stores the analysis', async () => {
    const { client, calls } = fakeClient(['Report.']);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 5, method: 'intel', params: { target: 'Acme', aspects: 'pricing, team ' } });

    const prior = await h.answerCall('hebbian.search', { result: { results: [{ id: 'p1', content: 'Acme raised' }] } });
    expect(prior.params).toEqual({
      tool: 'hebbian.search',
      args: { query: 'competitive intelligence Acme', top_k: 5 },
    });
    const web = await h.answerCall('kurai.web_search', {
      result: { results: [{ title: 'Acme site', snippet: 'We sell', url: 'https://acme' }] },
    });
    expect(web.params).toEqual({ tool: 'kurai.web_search', args: { query: 'Acme company product overview' } });
    const news = await h.answerCall('kurai.news_search', {
      result: { results: [{ title: 'Acme cuts prices', snippet: 'Today' }, { title: 'Second', snippet: 'More' }] },
    });
    expect(news.params).toEqual({ tool: 'kurai.news_search', args: { query: 'Acme', time_range: 'month' } });
    const ingest = await h.answerCall('hebbian.ingest', { result: {} });
    expect(ingest.params).toEqual({
      tool: 'hebbian.ingest',
      args: { question: 'Competitive intelligence on Acme', answer: 'Report.', pulled_ids: ['p1'] },
    });

    const response = await h.waitFor((m) => m.id === 5);
    await h.close();
    expect(calls).toEqual([
      {
        model: 'test-model',
        messages: [
          {
            role: 'user',
            content:
              'Competitive Intelligence Report: Acme\n\nAnalyze the following aspects: pricing, team\n' +
              '\n## Prior Intelligence (from memory):\n- Acme raised\n' +
              '\n## Web Research:\n- [Acme site]: We sell\n' +
              '\n## Recent News:\n- [Acme cuts prices]: Today\n- [Second]: More\n' +
              '\nProduce a structured competitive intelligence report covering each aspect.\n' +
              'Note any changes from prior intelligence. Be specific with facts, numbers, and dates.',
          },
        ],
        temperature: 0.2,
        max_tokens: 800,
      },
    ]);
    expect(response.result).toEqual({
      target: 'Acme',
      aspects: ['pricing', 'team'],
      analysis: 'Report.',
      sources_web: 1,
      sources_news: 2,
      prior_intel_used: 1,
    });
  });

  it('uses the default aspects and falls back to {} when pods time out', async () => {
    const { client, calls } = fakeClient(['']);
    const h = startHarness(client, 30);
    h.send({ jsonrpc: '2.0', id: 1, method: 'intel', params: 'Globex' });
    const response = await h.waitFor((m) => m.id === 1);
    await h.close();
    expect(calls[0]?.messages[0]?.content).toBe(
      'Competitive Intelligence Report: Globex\n\nAnalyze the following aspects: product, pricing, recent news, strengths, weaknesses\n' +
        '\nProduce a structured competitive intelligence report covering each aspect.\n' +
        'Note any changes from prior intelligence. Be specific with facts, numbers, and dates.',
    );
    expect(response.result).toEqual({
      target: 'Globex',
      aspects: ['product', 'pricing', 'recent news', 'strengths', 'weaknesses'],
      analysis: '',
      sources_web: 0,
      sources_news: 0,
      prior_intel_used: 0,
    });
  });

  it('reports a non-string aspect like Python join did', async () => {
    const { client } = fakeClient([]);
    const h = startHarness(client, 10);
    h.send({ jsonrpc: '2.0', id: 1, method: 'intel', params: { target: 'A', aspects: ['x', 2] } });
    const response = await h.waitFor((m) => m.id === 1);
    await h.close();
    expect(response.error).toEqual({ code: -32000, message: 'sequence item 1: expected str instance, int found' });
  });
});
