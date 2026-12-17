import { afterEach, describe, expect, it, vi } from 'vitest';
import { completion, jsonResponse, runLines, type FetchCall } from '@test/helpers';
import { parseCompletion } from '@/llm';
import { readLines } from '@/stdio';

function stubFetch(...responses: Array<Response | Error>): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error('unexpected fetch');
      if (next instanceof Error) throw next;
      return next;
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('adr-advocate pod', () => {
  it('answers ping with the agent name', async () => {
    expect(await runLines(['{"jsonrpc":"2.0","id":1,"method":"ping"}'])).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{"agent":"adr-advocate","status":"ok"}}',
    ]);
  });

  it('rejects unknown methods, including shutdown', async () => {
    expect(await runLines(['{"jsonrpc":"2.0","id":2,"method":"shutdown"}'])).toEqual([
      '{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"method not found: shutdown"}}',
    ]);
  });

  it('makes the opening case with the configured model and key', async () => {
    const calls = stubFetch(completion('Use Postgres.', 5, 7));
    const lines = await runLines(['{"jsonrpc":"2.0","id":3,"method":"argue","params":{"question":"SQL or NoSQL?"}}'], {
      OPENROUTER_API_KEY: 'sk-test',
      LLM_BASE_URL: 'http://llm.local/v1',
      LLM_MODEL: 'test-model',
    });
    expect(lines).toEqual(['{"jsonrpc":"2.0","id":3,"result":{"argument":"Use Postgres.","tokens_in":5,"tokens_out":7}}']);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://llm.local/v1/chat/completions');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer sk-test' });
    const body = JSON.parse(String(calls[0].init.body));
    expect(Object.keys(body)).toEqual(['max_tokens', 'messages', 'model', 'temperature']);
    expect(body.max_tokens).toBe(600);
    expect(body.temperature).toBe(0.7);
    expect(body.model).toBe('test-model');
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('making the case for one technical option');
    expect(body.messages[1]).toEqual({
      content: 'Make the case for the best option for this decision:\n\nSQL or NoSQL?',
      role: 'user',
    });
  });

  it('answers the opponent when opponent_said is given', async () => {
    const calls = stubFetch(completion('Still Postgres.'));
    await runLines(['{"jsonrpc":"2.0","id":4,"method":"argue","params":{"question":"Q","opponent_said":"Mongo scales"}}']);
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.messages[1].content).toBe(
      "The question: Q\n\nThe skeptic responded:\n\nMongo scales\n\nRespond to their specific points. Add new reasoning or concede where they're right.",
    );
  });

  it('defaults to OpenRouter, the lm-studio key and deepseek', async () => {
    const calls = stubFetch(completion('x'));
    await runLines(['{"id":5,"method":"argue","params":{}}']);
    expect(calls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer lm-studio');
    expect(JSON.parse(String(calls[0].init.body)).model).toBe('deepseek/deepseek-chat');
  });

  it('maps LLM failures to -32000 with the Go error text', async () => {
    stubFetch(jsonResponse('rate limited', 429), jsonResponse({ choices: [] }), new TypeError('fetch failed'));
    const lines = await runLines([
      '{"id":6,"method":"argue","params":{"question":"Q"}}',
      '{"id":7,"method":"argue","params":{"question":"Q"}}',
      '{"id":8,"method":"argue","params":{"question":"Q"}}',
    ]);
    expect(lines[0]).toBe('{"jsonrpc":"2.0","id":6,"error":{"code":-32000,"message":"openrouter 429: rate limited"}}');
    expect(lines[1]).toBe('{"jsonrpc":"2.0","id":7,"error":{"code":-32000,"message":"no choices"}}');
    expect(JSON.parse(lines[2]).error.message).toBe(
      'openrouter: Post "https://openrouter.ai/api/v1/chat/completions": fetch failed',
    );
  });

  it('skips lines Go could not unmarshal and keeps the order of answers', async () => {
    const lines = await runLines(
      'garbage\n\n{"id":"x","method":"ping"}\n{"id":1.5,"method":"ping"}\nnull\r\n{"ID":9,"Method":"ping"}\r\n{"id":10,"method":"ping"}',
    );
    expect(lines).toEqual([
      '{"jsonrpc":"2.0","id":0,"error":{"code":-32601,"message":"method not found: "}}',
      '{"jsonrpc":"2.0","id":9,"result":{"agent":"adr-advocate","status":"ok"}}',
      '{"jsonrpc":"2.0","id":10,"result":{"agent":"adr-advocate","status":"ok"}}',
    ]);
  });

  it('escapes HTML characters like the Go encoder', async () => {
    stubFetch(completion('a < b && c > d'));
    const [line] = await runLines(['{"id":11,"method":"argue","params":{"question":"<q>"}}']);
    expect(line).toContain('"argument":"a \\u003c b \\u0026\\u0026 c \\u003e d"');
  });

  it('reads completions like the Go struct decoder', () => {
    expect(parseCompletion('not json').choices).toBe(0);
    expect(parseCompletion('{"choices":[1]}')).toEqual({ choices: 1, content: '', promptTokens: 0, completionTokens: 0 });
    expect(parseCompletion('{"Choices":[{"Message":{"Content":"hi"}}],"usage":{"prompt_tokens":1.5,"completion_tokens":3}}')).toEqual({
      choices: 1,
      content: 'hi',
      promptTokens: 0,
      completionTokens: 3,
    });
  });

  it('stops reading at a line longer than the 1 MiB scanner buffer', async () => {
    const lines: string[] = [];
    await expect(async () => {
      for await (const line of readLines([Buffer.from(`${'x'.repeat(1024 * 1024)}\n{"id":1}\n`)])) lines.push(line);
    }).rejects.toThrow('token too long');
    expect(lines).toEqual([]);
    const ok = await runLines([`{"id":1,"method":"ping","params":"${'y'.repeat(1024 * 1024)}"}`, '{"id":2,"method":"ping"}']);
    expect(ok).toEqual([]);
  });
});
