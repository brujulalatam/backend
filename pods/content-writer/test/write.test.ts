import { describe, expect, it } from 'vitest';
import { fakeClient, startHarness } from '@test/harness';

describe('content-writer requests', () => {
  it('answers ping and rejects unknown methods', async () => {
    const { client } = fakeClient([]);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    h.send({ jsonrpc: '2.0', id: 2, method: 'shutdown' });
    await h.close();
    expect(h.output).toEqual([
      { jsonrpc: '2.0', id: 1, result: { status: 'ok', agent: 'content-writer' } },
      { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'method not found: shutdown' } },
    ]);
  });

  it('requires a topic', async () => {
    const { client } = fakeClient([]);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'write', params: { topic: null } });
    await h.close();
    expect(h.output).toEqual([{ jsonrpc: '2.0', id: 1, result: { error: 'topic is required' } }]);
  });

  it('researches, writes and stores the first 500 characters', async () => {
    const article = `# Title\n\n${'word '.repeat(150)}`;
    const { client, calls } = fakeClient([article]);
    const h = startHarness(client);
    h.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'write',
      params: { message: 'Rust for web', format: 'tweet thread', tone: 'casual' },
    });
    const prior = await h.answerCall('hebbian.search', { result: { results: [{ id: 'k', content: 'Axum exists' }] } });
    expect(prior.params).toEqual({ tool: 'hebbian.search', args: { query: 'Rust for web', top_k: 5 } });
    const web = await h.answerCall('kurai.web_search', {
      result: { results: [{ title: 'Axum', url: 'https://axum', snippet: 'Web framework' }] },
    });
    expect(web.params).toEqual({ tool: 'kurai.web_search', args: { query: 'Rust for web' } });
    const ingest = await h.answerCall('hebbian.ingest', { result: {} });
    expect(ingest.params).toEqual({
      tool: 'hebbian.ingest',
      args: { question: 'Content about Rust for web', answer: article.slice(0, 500), pulled_ids: ['k'] },
    });
    const response = await h.waitFor((m) => m.id === 3);
    await h.close();

    expect(calls).toEqual([
      {
        model: 'test-model',
        messages: [
          {
            role: 'user',
            content:
              'Write a tweet thread about: Rust for web\n\nTone: casual\n' +
              '\n## Background Knowledge:\n- Axum exists\n' +
              '\n## Current Research:\n- [Axum](https://axum): Web framework\n' +
              '\nWrite a well-structured tweet thread with:\n' +
              '- A compelling introduction\n' +
              '- Clear sections with headers\n' +
              '- Specific facts and examples (cite sources where possible)\n' +
              '- A conclusion with takeaways\n' +
              '\n' +
              'Output the full tweet thread in markdown format.',
          },
        ],
        temperature: 0.5,
        max_tokens: 1500,
      },
    ]);
    expect(response.result).toEqual({
      topic: 'Rust for web',
      format: 'tweet thread',
      tone: 'casual',
      content: article,
      sources: [{ title: 'Axum', url: 'https://axum' }],
      prior_knowledge_used: 1,
      word_count: 152,
    });
  });

  it('uses the default format and tone when the other pods fail', async () => {
    const { client, calls } = fakeClient(['Short piece']);
    const h = startHarness(client);
    h.send({ jsonrpc: '2.0', id: 1, method: 'write', params: { topic: 'AI' } });
    await h.answerCall('hebbian.search', { error: { code: -32002, message: 'pod crashed' } });
    await h.answerCall('kurai.web_search', { result: { error: 'upstream down' } });
    await h.answerCall('hebbian.ingest', { result: {} });
    const response = await h.waitFor((m) => m.id === 1);
    await h.close();
    expect(calls[0]?.messages[0]?.content).toContain('Write a blog post about: AI\n\nTone: professional\n\nWrite a well-structured blog post with:');
    expect(response.result).toMatchObject({ format: 'blog post', tone: 'professional', sources: [], word_count: 2 });
  });
});
