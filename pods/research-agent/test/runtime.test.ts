import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { InterPodClient, LineReader, TIMED_OUT, serve } from '@/runtime';

function setup(timeoutMs = 200) {
  const input = new PassThrough();
  const reader = new LineReader(input);
  const written: Array<Record<string, unknown>> = [];
  const inbound: string[] = [];
  const client = new InterPodClient(reader, (line) => written.push(JSON.parse(line)), inbound, timeoutMs);
  return { input, reader, written, inbound, client };
}

describe('LineReader', () => {
  it('returns lines in order, then null at end of input', async () => {
    const { input, reader } = setup();
    input.write('a\nb\r\n');
    input.end('c');
    expect(await reader.next()).toBe('a');
    expect(await reader.next()).toBe('b');
    expect(await reader.next()).toBe('c');
    expect(await reader.next()).toBeNull();
  });

  it('times out when nothing arrives', async () => {
    const { reader } = setup();
    expect(await reader.next(20)).toBe(TIMED_OUT);
  });
});

describe('InterPodClient', () => {
  it('sends __mcp_meta_call__ with ids from 10001 and returns the matching result', async () => {
    const { input, written, inbound, client } = setup();
    const pending = client.call('hebbian.search', { query: 'q' });
    await new Promise((r) => setTimeout(r, 5));
    expect(written[0]).toEqual({
      jsonrpc: '2.0',
      id: 10001,
      method: '__mcp_meta_call__',
      params: { tool: 'hebbian.search', args: { query: 'q' } },
    });
    input.write('{"jsonrpc":"2.0","id":5,"method":"ping"}\n');
    input.write('not json\n\n');
    input.write('{"jsonrpc":"2.0","id":10001,"result":{"results":[]}}\n');
    expect(await pending).toEqual({ results: [] });
    expect(inbound).toEqual(['{"jsonrpc":"2.0","id":5,"method":"ping"}']);

    const second = client.call('x.y', {});
    await new Promise((r) => setTimeout(r, 5));
    expect(written[1]?.id).toBe(10002);
    input.write('{"jsonrpc":"2.0","id":10002}\n');
    expect(await second).toEqual({});
  });

  it('maps errors, timeouts and a closed stdin', async () => {
    const { input, client } = setup(50);
    const failing = client.call('a.b', {});
    await new Promise((r) => setTimeout(r, 5));
    input.write('{"jsonrpc":"2.0","id":10001,"error":{"code":-32601,"message":"tool not found: a.b"}}\n');
    expect(await failing).toEqual({ error: 'tool not found: a.b' });

    expect(await client.call('a.b', {})).toEqual({ error: 'timeout waiting for inter-pod response' });
    expect(await client.callSafe('a.b', {})).toEqual({});

    const closed = client.call('a.b', {});
    input.end();
    expect(await closed).toEqual({ error: 'stdin closed' });
  });

  it('callSafe returns {} when the answer line is not an object', async () => {
    const { input, client } = setup();
    const pending = client.callSafe('a.b', {});
    await new Promise((r) => setTimeout(r, 5));
    input.write('[1,2]\n');
    expect(await pending).toEqual({});
  });
});

describe('serve', () => {
  it('handles queued inbound lines right after the current request', async () => {
    const input = new PassThrough();
    const reader = new LineReader(input);
    const inbound: string[] = [];
    const seen: string[] = [];
    const done = serve(reader, inbound, async (line) => {
      seen.push(line);
      if (line === 'first') inbound.push('queued');
    });
    input.write('first\nsecond\n');
    input.end();
    await done;
    expect(seen).toEqual(['first', 'queued', 'second']);
  });
});
