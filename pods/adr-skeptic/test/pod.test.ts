import { afterEach, describe, expect, it, vi } from 'vitest';
import { completion, jsonResponse, runLines, type FetchCall } from '@test/helpers';
import { SYSTEM_PROMPT } from '@/agent';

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

describe('adr-skeptic pod', () => {
  it('answers ping with the agent name', async () => {
    expect(await runLines(['{"jsonrpc":"2.0","id":1,"method":"ping"}'])).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{"agent":"adr-skeptic","status":"ok"}}',
    ]);
  });

  it('rejects unknown methods, including shutdown', async () => {
    expect(await runLines(['{"jsonrpc":"2.0","id":2,"method":"shutdown"}'])).toEqual([
      '{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"method not found: shutdown"}}',
    ]);
  });

  it('maps LLM failures to -32000 with the Go error text', async () => {
    stubFetch(jsonResponse('boom', 500), jsonResponse('{}'));
    const lines = await runLines([
      '{"id":6,"method":"challenge","params":{}}',
      '{"id":7,"method":"challenge","params":"not an object"}',
    ]);
    expect(lines).toEqual([
      '{"jsonrpc":"2.0","id":6,"error":{"code":-32000,"message":"openrouter 500: boom"}}',
      '{"jsonrpc":"2.0","id":7,"error":{"code":-32000,"message":"no choices"}}',
    ]);
  });

  it('calls the LLM with the original prompt and parameters', async () => {
    const calls = stubFetch(completion('answer', 3, 4));
    const lines = await runLines([`{"jsonrpc":"2.0","id":3,"method":"challenge","params":{"proposal":"Use Kafka"}}`], {
      OPENROUTER_API_KEY: 'sk-test',
    });
    expect(lines).toEqual(['{"jsonrpc":"2.0","id":3,"result":{"argument":"answer","tokens_in":3,"tokens_out":4}}']);
    expect(calls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[0].init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer sk-test' });
    const body = JSON.parse(String(calls[0].init.body));
    expect(Object.keys(body)).toEqual(['max_tokens', 'messages', 'model', 'temperature']);
    expect(body.max_tokens).toBe(600);
    expect(body.temperature).toBe(0.7);
    expect(body.model).toBe('deepseek/deepseek-chat');
    expect(body.messages[0]).toEqual({ content: SYSTEM_PROMPT, role: 'system' });
    expect(body.messages[1]).toEqual({ content: 'The following proposal has been made:\n\nUse Kafka\n\nChallenge this. Argue for the alternative. Find weaknesses.', role: 'user' });
  });

  it('answers the advocate in later rounds', async () => {
    const calls = stubFetch(completion('fine'));
    await runLines(['{"id":4,"method":"challenge","params":{"proposal":"P","opponent_said":"Kafka is durable"}}']);
    expect(JSON.parse(String(calls[0].init.body)).messages[1].content).toBe(
      'The advocate responded to your challenge:\n\nKafka is durable\n\nMake your final rebuttal or concede if their points are valid.',
    );
  });
});
