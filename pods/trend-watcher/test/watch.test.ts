import { describe, expect, it } from 'vitest';
import { fakeClient, startHarness } from '@test/harness';

const ANALYZE_TAIL =
  '\nAnalyze these trends:\n' +
  '1. Identify the top 3-5 key trends\n' +
  '2. For each trend: is it NEW, GROWING, STABLE, or DECLINING?\n' +
  '3. Compare with historical context — what changed?\n' +
  '4. Flag any surprising developments\n' +
  '\n' +
  'Format as a structured trend report.';

describe('trend-watcher requests', () => {
  it('answers ping and rejects unknown methods', async () => {
    const { client } = fakeClient([]);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    h.send({ jsonrpc: '2.0', id: 2, method: 'trend' });
    await h.close();
    expect(h.output).toEqual([
      { jsonrpc: '2.0', id: 1, result: { status: 'ok', agent: 'trend-watcher' } },
      { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'method not found: trend' } },
    ]);
  });

  it('watches a topic with news, history and a stored snapshot', async () => {
    const analysis = '- AI agents: GROWING\n- Crypto winter: declining\nNothing else';
    const { client, calls } = fakeClient([analysis]);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 7, method: 'watch', params: { topic: 'AI', category: 'science' } });
    const news = await h.answerCall('kurai.news_search', {
      result: { results: [{ title: 'Agents everywhere', snippet: 'Big week' }] },
    });
    expect(news.params).toEqual({ tool: 'kurai.news_search', args: { query: 'AI', time_range: 'week' } });
    const prior = await h.answerCall('hebbian.search', { result: { results: [{ id: 'h1', content: 'Last week: chips' }] } });
    expect(prior.params).toEqual({ tool: 'hebbian.search', args: { query: 'AI', top_k: 5 } });
    const ingest = await h.answerCall('hebbian.ingest', { result: {} });
    expect(ingest.params).toEqual({
      tool: 'hebbian.ingest',
      args: { question: 'Trend analysis: AI', answer: analysis, pulled_ids: ['h1'] },
    });
    const response = await h.waitFor((m) => m.id === 7);
    await h.close();
    expect(calls).toEqual([
      {
        model: 'test-model',
        messages: [
          {
            role: 'user',
            content:
              'Trend Analysis: AI (science)\n\n## Current News/Trends:\n- [Agents everywhere]: Big week\n' +
              '\n## Historical Context (from memory):\n- Last week: chips\n' +
              ANALYZE_TAIL,
          },
        ],
        temperature: 0.3,
        max_tokens: 800,
      },
    ]);
    expect(response.result).toEqual({
      topic: 'AI',
      category: 'science',
      analysis,
      trends_identified: 2,
      news_sources: 1,
      historical_context_used: 1,
    });
  });

  it('falls back to trending news for the category when there is no topic', async () => {
    const { client, calls } = fakeClient(['']);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'watch' });
    const trending = await h.answerCall('kurai.trending_news', { result: { error: 'down' } });
    expect(trending.params).toEqual({ tool: 'kurai.trending_news', args: {} });
    const prior = await h.answerCall('hebbian.search', { result: {} });
    expect(prior.params).toEqual({ tool: 'hebbian.search', args: { query: 'trending tech news', top_k: 5 } });
    const response = await h.waitFor((m) => m.id === 1);
    await h.close();
    expect(calls[0]?.messages[0]?.content).toBe(
      'Trend Analysis (tech)\n\n## Current News/Trends:\nNo current trends found.\n' + ANALYZE_TAIL,
    );
    expect(response.result).toEqual({
      topic: '(general)',
      category: 'tech',
      analysis: '',
      trends_identified: 0,
      news_sources: 0,
      historical_context_used: 0,
    });
  });
});
