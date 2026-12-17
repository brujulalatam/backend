import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse, runLines } from '@test/helpers';
import { hasConcession, parseExecuteResponse } from '@/debate';

interface ExecuteCall {
  url: string;
  headers: Record<string, string>;
  body: string;
  tool: string;
  args: Record<string, unknown>;
}

type Reply = (args: Record<string, unknown>, call: number) => Response | Error;

function stubExecute(replies: Record<string, Reply>): ExecuteCall[] {
  const calls: ExecuteCall[] = [];
  const counts: Record<string, number> = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const body = String(init.body);
      const payload = JSON.parse(body) as { tool: string; arguments: Record<string, unknown> };
      calls.push({ url, headers: init.headers as Record<string, string>, body, tool: payload.tool, args: payload.arguments });
      counts[payload.tool] = (counts[payload.tool] ?? 0) + 1;
      const reply = replies[payload.tool];
      if (!reply) return jsonResponse({ error: `tool not found: ${payload.tool}` });
      const answer = reply(payload.arguments, counts[payload.tool]);
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  );
  return calls;
}

const ok = (result: Record<string, unknown>): Response => jsonResponse({ result, durationMs: 1, requestId: 'req_1' });

function debateReplies(skepticText: (call: number) => string): Record<string, Reply> {
  return {
    'adr-advocate.argue': (_args, call) => ok({ argument: `advocate ${call}`, tokens_in: 100, tokens_out: 50 }),
    'adr-skeptic.challenge': (_args, call) => ok({ argument: skepticText(call), tokens_in: 200, tokens_out: 60 }),
    'adr-decision-maker.decide': () => ok({ decision: 'Pick A', tokens_in: 300, tokens_out: 70 }),
    'adr-writer.write': () => ok({ adr: '# ADR', tokens_in: 400, tokens_out: 80 }),
    'hebbian.ingest': () => ok({ stored: true }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('adr-moderator pod', () => {
  it('answers ping and rejects unknown methods', async () => {
    expect(await runLines(['{"jsonrpc":"2.0","id":1,"method":"ping"}', '{"id":2,"method":"shutdown"}'])).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{"agent":"adr-moderator","status":"ok"}}',
      '{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"method not found: shutdown"}}',
    ]);
  });

  it('requires a question (or message)', async () => {
    expect(await runLines(['{"id":3,"method":"debate","params":{"question":""}}', '{"id":4,"method":"debate"}'])).toEqual([
      '{"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"question is required"}}',
      '{"jsonrpc":"2.0","id":4,"error":{"code":-32602,"message":"question is required"}}',
    ]);
  });

  it('runs three rounds, streams progress, writes the ADR and ingests the decision', async () => {
    const calls = stubExecute(debateReplies((call) => `skeptic ${call}`));
    const lines = await runLines(['{"jsonrpc":"2.0","id":5,"method":"debate","params":{"message":"Monolith or services?"}}'], {
      MCP_META_URL: 'http://mcp.local',
      AUTH_FREE_KEY: 'free-key',
      MCP_META_API_KEY: 'other-key',
    });

    expect(calls.map((call) => call.tool)).toEqual([
      'adr-advocate.argue',
      'adr-skeptic.challenge',
      'adr-advocate.argue',
      'adr-skeptic.challenge',
      'adr-advocate.argue',
      'adr-skeptic.challenge',
      'adr-decision-maker.decide',
      'adr-writer.write',
      'hebbian.ingest',
    ]);
    expect(calls[0].url).toBe('http://mcp.local/v1/execute');
    expect(calls[0].headers).toEqual({ 'Content-Type': 'application/json', 'X-API-Key': 'free-key' });
    expect(calls[0].body).toBe('{"arguments":{"question":"Monolith or services?"},"tool":"adr-advocate.argue"}');
    expect(calls[1].args).toEqual({ proposal: 'advocate 1' });
    expect(calls[2].body).toBe(
      '{"arguments":{"opponent_said":"skeptic 1","question":"Monolith or services?"},"tool":"adr-advocate.argue"}',
    );
    expect(calls[3].args).toEqual({ opponent_said: 'advocate 2', proposal: 'advocate 2' });

    const transcriptText =
      '[ADVOCATE, round 1]\nadvocate 1\n\n[SKEPTIC, round 1]\nskeptic 1\n\n' +
      '[ADVOCATE, round 2]\nadvocate 2\n\n[SKEPTIC, round 2]\nskeptic 2\n\n' +
      '[ADVOCATE, round 3]\nadvocate 3\n\n[SKEPTIC, round 3]\nskeptic 3\n\n';
    expect(calls[6].args).toEqual({ question: 'Monolith or services?', transcript: transcriptText });
    expect(Object.keys(calls[7].args)).toEqual(['decision', 'question', 'transcript']);
    expect(calls[7].args.decision).toBe('Pick A');
    expect(calls[8].args).toEqual({ answer: 'Pick A', question: 'Monolith or services?' });

    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe('{"jsonrpc":"2.0","method":"progress","params":{"agent":"advocate","content":"advocate 1","round":1}}');
    expect(lines[1]).toBe('{"jsonrpc":"2.0","method":"progress","params":{"agent":"skeptic","content":"skeptic 1","round":1}}');
    expect(lines[6]).toBe('{"jsonrpc":"2.0","method":"progress","params":{"agent":"decision-maker","content":"Pick A","round":0}}');

    const response = JSON.parse(lines[7]);
    expect(response.id).toBe(5);
    expect(Object.keys(response.result)).toEqual([
      'adr',
      'concession_detected',
      'cost',
      'decision',
      'question',
      'rounds',
      'transcript',
    ]);
    expect(response.result.adr).toBe('# ADR');
    expect(response.result.rounds).toBe(3);
    expect(response.result.concession_detected).toBe(false);
    expect(response.result.transcript[0]).toEqual({ agent: 'advocate', round: 1, content: 'advocate 1' });
    expect(Object.keys(response.result.transcript[0])).toEqual(['agent', 'round', 'content']);
    // 3 x (100 + 200) + 300 + 400 in, 3 x (50 + 60) + 70 + 80 out
    expect(response.result.cost).toEqual({
      total_tokens_in: 1600,
      total_tokens_out: 480,
      estimated_cost_usd: 1600 * 0.00000014 + 480 * 0.00000028,
    });
    expect(Object.keys(response.result.cost)).toEqual(['total_tokens_in', 'total_tokens_out', 'estimated_cost_usd']);
  });

  it('stops early when a side concedes', async () => {
    const calls = stubExecute(debateReplies(() => 'Fine, I CONCEDE the point.'));
    const lines = await runLines(['{"id":6,"method":"debate","params":{"question":"Q"}}'], { MCP_META_API_KEY: 'api-key' });
    expect(calls).toHaveLength(5);
    expect(calls[0].headers['X-API-Key']).toBe('api-key');
    const response = JSON.parse(lines[lines.length - 1]);
    expect(response.result.rounds).toBe(1);
    expect(response.result.concession_detected).toBe(true);
    expect(lines).toHaveLength(4);
  });

  it('returns pod failures inside the result, as the Go pod did', async () => {
    stubExecute({});
    const [line] = await runLines(['{"id":7,"method":"debate","params":{"question":"Q"}}']);
    expect(line).toBe(
      '{"jsonrpc":"2.0","id":7,"result":{"error":"advocate round 1: call adr-advocate.argue: tool not found: adr-advocate.argue"}}',
    );
  });

  it('sends no API key when none is configured and tolerates non-JSON answers and ingest failures', async () => {
    const replies = debateReplies((call) => `skeptic ${call}`);
    replies['adr-advocate.argue'] = () => new Response('<html>bad gateway</html>', { status: 502 });
    replies['hebbian.ingest'] = () => new Error('connection refused');
    const calls = stubExecute(replies);
    const lines = await runLines(['{"id":8,"method":"debate","params":{"question":"Q"}}']);
    expect(calls[0].headers).toEqual({ 'Content-Type': 'application/json' });
    expect(calls[0].url).toBe('http://127.0.0.1:9876/v1/execute');
    const response = JSON.parse(lines[lines.length - 1]);
    expect(response.result.transcript[0].content).toBe('');
    expect(response.result.adr).toBe('# ADR');
  });

  it('reports network failures with the tool name', async () => {
    stubExecute({ 'adr-advocate.argue': () => ok({ argument: 'a' }), 'adr-skeptic.challenge': () => new TypeError('fetch failed') });
    const [, line] = await runLines(['{"id":9,"method":"debate","params":{"question":"Q"}}']);
    expect(JSON.parse(line).result.error).toBe(
      'skeptic round 1: call adr-skeptic.challenge: Post "http://127.0.0.1:9876/v1/execute": fetch failed',
    );
  });

  it('detects concession markers case-insensitively', () => {
    expect(hasConcession("You're right about latency")).toBe(true);
    expect(hasConcession('The Advocate Is Correct here')).toBe(true);
    expect(hasConcession('I disagree entirely')).toBe(false);
  });

  it('decodes /v1/execute answers like the Go struct', () => {
    expect(parseExecuteResponse('{"Result":{"a":1},"error":5}')).toEqual({ result: { a: 1 }, error: '' });
    expect(parseExecuteResponse('{"result":"x","error":"boom"}')).toEqual({ result: null, error: 'boom' });
    expect(parseExecuteResponse('oops')).toEqual({ result: null, error: '' });
  });
});
