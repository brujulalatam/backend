import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { PassThrough, Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { Canceled, Context, DeadlineExceeded } from '@/common/context';
import { Logger } from '@/common/logger';
import { JsonRpcError, type Request, type Response } from '@/jsonrpc/jsonrpc';
import { SseTransport } from '@/transport/sse';
import { StdioTransport } from '@/transport/stdio';
import type { RpcHandler, Transport } from '@/transport/transport';

// Go: internal/transport/transport_test.go and sse_integration_test.go.

class MockHandler implements RpcHandler {
  calls = 0;
  constructor(
    private readonly response?: Response,
    private readonly err?: Error,
  ) {}
  async handle(): Promise<Response | undefined> {
    this.calls++;
    if (this.err) throw this.err;
    return this.response;
  }
}

/** Go's echoHandler: answers {"method":..., "received":true} with the request id. */
class EchoHandler implements RpcHandler {
  calls = 0;
  async handle(_ctx: Context, req: Request): Promise<Response> {
    this.calls++;
    return { jsonrpc: '2.0', id: req.id, result: { method: req.method, received: true } };
  }
}

function sink(): { stream: Writable; text: () => string } {
  let out = '';
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      out += chunk.toString();
      cb();
    },
  });
  return { stream, text: () => out };
}

function memoryLogger(): { logger: Logger; text: () => string } {
  let out = '';
  return { logger: new Logger({ level: 'debug', write: (l) => (out += l) }), text: () => out };
}

const line = (r: Partial<Request>) => JSON.stringify({ jsonrpc: '2.0', ...r }) + '\n';
const bg = () => Context.background();

describe('StdioTransport', () => {
  it('NewStdioTransport keeps its streams', () => {
    const stdin = Readable.from([]);
    const { stream: stdout } = sink();
    const t = new StdioTransport(stdin, stdout);
    const fields = t as unknown as { stdin: unknown; stdout: unknown };
    expect(fields.stdin).toBe(stdin);
    expect(fields.stdout).toBe(stdout);
  });

  it('NewDefaultStdioTransport', () => {
    const t = new StdioTransport();
    const fields = t as unknown as { stdin: unknown; stdout: unknown };
    expect(fields.stdin).toBe(process.stdin);
    expect(fields.stdout).toBe(process.stdout);
  });

  it('SetLogger', () => {
    const t = new StdioTransport(Readable.from([]), sink().stream);
    const { logger } = memoryLogger();
    t.setLogger(logger);
    expect((t as unknown as { logger: unknown }).logger).toBe(logger);
  });

  it('Shutdown sets the flag', async () => {
    const t = new StdioTransport(Readable.from([]), sink().stream);
    await expect(t.shutdown(bg())).resolves.toBeUndefined();
    expect((t as unknown as { closed: boolean }).closed).toBe(true);
  });

  it('Start: empty input', async () => {
    const t = new StdioTransport(Readable.from([]), sink().stream);
    await expect(t.start(bg(), new MockHandler())).resolves.toBeUndefined();
  });

  it('Start: valid request', async () => {
    const out = sink();
    const t = new StdioTransport(Readable.from([line({ id: 1, method: 'test' })]), out.stream);
    await t.start(bg(), new MockHandler({ jsonrpc: '2.0', id: 1, result: { status: 'ok' } }));
    expect(out.text()).toContain('2.0');
    expect(out.text()).toBe('{"jsonrpc":"2.0","id":1,"result":{"status":"ok"}}\n');
  });

  it('Start: invalid JSON answers a parse error', async () => {
    const out = sink();
    const t = new StdioTransport(Readable.from(['not valid json\n']), out.stream);
    await t.start(bg(), new MockHandler());
    expect(out.text()).toContain('parse error');
    expect(out.text()).toMatch(/^\{"jsonrpc":"2.0","id":null,"error":\{"code":-32700,"message":"parse error: .+"\}\}\n$/);
  });

  it('Start: empty lines are skipped', async () => {
    const out = sink();
    const handler = new MockHandler();
    const t = new StdioTransport(Readable.from(['\n\n\n']), out.stream);
    await t.start(bg(), handler);
    expect(out.text()).toBe('');
    expect(handler.calls).toBe(0);
  });

  it('Start: context deadline', async () => {
    const t = new StdioTransport(new PassThrough(), sink().stream);
    const [ctx, cancel] = bg().withTimeout(50);
    try {
      await expect(t.start(ctx, new MockHandler())).rejects.toBe(DeadlineExceeded);
    } finally {
      cancel();
    }
  });

  it('Start: notifications get no output', async () => {
    const out = sink();
    const t = new StdioTransport(Readable.from([line({ id: null, method: 'notifications/test' })]), out.stream);
    await t.start(bg(), new MockHandler(undefined));
    expect(out.text()).toBe('');
  });

  it('Start: multiple requests', async () => {
    const handler = new MockHandler({ jsonrpc: '2.0', id: null, result: {} });
    const t = new StdioTransport(Readable.from([line({ id: 1, method: 'test1' }) + line({ id: 2, method: 'test2' })]), sink().stream);
    await t.start(bg(), handler);
    expect(handler.calls).toBe(2);
  });

  it('sendResponse before Start writes nothing (nil encoder)', () => {
    const out = sink();
    const t = new StdioTransport(Readable.from([]), out.stream);
    (t as unknown as { sendResponse: (r: Response) => void }).sendResponse({ jsonrpc: '2.0', id: 1 });
    expect(out.text()).toBe('');
  });

  it('Start: handler errors are logged, not answered', async () => {
    const out = sink();
    const log = memoryLogger();
    const t = new StdioTransport(Readable.from([line({ id: 1, method: 'test' })]), out.stream);
    t.setLogger(log.logger);
    await expect(t.start(bg(), new MockHandler(undefined, new JsonRpcError(-1, 'test error')))).resolves.toBeUndefined();
    expect(out.text()).toBe('');
    expect(log.text()).toContain('msg="handler error" error="test error"');
  });

  it('sendResponse: write errors are logged', async () => {
    const failing = new Writable({
      write(_chunk, _enc, cb) {
        cb(new Error('short write'));
      },
    });
    const log = memoryLogger();
    const t = new StdioTransport(Readable.from([line({ id: 1, method: 'test' })]), failing);
    t.setLogger(log.logger);
    await t.start(bg(), new MockHandler({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
    await new Promise((r) => setImmediate(r));
    expect(log.text()).toContain('failed to write response');
  });

  it('Start: a read error is returned', async () => {
    const stdin = new PassThrough();
    const t = new StdioTransport(stdin, sink().stream);
    setTimeout(() => stdin.destroy(new Error('unexpected EOF')), 10);
    await expect(t.start(bg(), new MockHandler())).rejects.toThrow('unexpected EOF');
  });

  it('Start: a line over 1 MiB is a scanner error', async () => {
    const t = new StdioTransport(Readable.from(['x'.repeat(1024 * 1024 + 1) + '\n']), sink().stream);
    await expect(t.start(bg(), new MockHandler())).rejects.toThrow('bufio.Scanner: token too long');
  });

  it('implements the interfaces', () => {
    const transports: Transport[] = [new StdioTransport(Readable.from([]), sink().stream), new SseTransport('127.0.0.1', 0)];
    const handler: RpcHandler = new MockHandler();
    expect(transports).toHaveLength(2);
    expect(handler).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

interface Running {
  transport: SseTransport;
  addr: string;
  cancel: () => void;
  done: Promise<unknown>;
}

const running: Running[] = [];
const openClients: SseTestClient[] = [];

afterEach(async () => {
  for (const c of openClients.splice(0)) c.close();
  for (const r of running.splice(0)) {
    r.cancel();
    await r.done;
  }
});

async function startSse(handler: RpcHandler): Promise<Running> {
  const transport = new SseTransport('127.0.0.1', 0);
  const [ctx, cancel] = bg().withCancel();
  const done = transport.start(ctx, handler).then(
    () => undefined,
    (err: unknown) => err,
  );
  const deadline = Date.now() + 5000;
  while (transport.addr() === '' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  const r = { transport, addr: transport.addr(), cancel, done };
  running.push(r);
  return r;
}

/** Go's sseTestClient: reads the endpoint event, then queues every data: line. */
class SseTestClient {
  endpoint = '';
  private readonly messages: string[] = [];
  private waiters: (() => void)[] = [];
  private req?: ClientRequest;

  static connect(addr: string): Promise<SseTestClient> {
    const client = new SseTestClient();
    openClients.push(client);
    return new Promise((resolve, reject) => {
      const req = httpRequest(`http://${addr}/sse`, (res: IncomingMessage) => {
        if (res.statusCode !== 200) {
          reject(new Error(`unexpected status: ${res.statusCode}`));
          return;
        }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          let idx: number;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const l = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (!l.startsWith('data: ')) continue;
            const data = l.slice('data: '.length).trim();
            if (client.endpoint === '') {
              client.endpoint = (JSON.parse(data) as { endpoint: string }).endpoint;
              resolve(client);
            } else {
              client.messages.push(data);
              for (const w of client.waiters.splice(0)) w();
            }
          }
        });
        res.on('error', () => undefined);
      });
      req.on('error', reject);
      req.end();
      client.req = req;
    });
  }

  async send(body: string): Promise<number> {
    const resp = await fetch(this.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    await resp.arrayBuffer();
    return resp.status;
  }

  async sendRequest(req: Partial<Request>): Promise<void> {
    const status = await this.send(JSON.stringify({ jsonrpc: '2.0', ...req }));
    if (status !== 202) throw new Error(`unexpected status: ${status}`);
  }

  async waitForResponse(timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (this.messages.length === 0) {
      if (Date.now() >= deadline) throw new Error('timeout waiting for response');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.messages.shift()!;
  }

  close(): void {
    this.req?.destroy();
  }
}

describe('SseTransport', () => {
  it('NewSSETransport', () => {
    const t = new SseTransport('localhost', 0);
    const fields = t as unknown as { host: string; port: number; clients: Map<number, unknown> };
    expect(fields.host).toBe('localhost');
    expect(fields.port).toBe(0);
    expect(fields.clients).toBeInstanceOf(Map);
  });

  it('SetLogger', () => {
    const t = new SseTransport('localhost', 0);
    const { logger } = memoryLogger();
    t.setLogger(logger);
    expect((t as unknown as { logger: unknown }).logger).toBe(logger);
  });

  it('Addr before Start is empty', () => {
    expect(new SseTransport('localhost', 0).addr()).toBe('');
  });

  it('Shutdown before Start', async () => {
    await expect(new SseTransport('localhost', 0).shutdown(bg())).resolves.toBeUndefined();
  });

  it('Start and cancel', async () => {
    const r = await startSse(new MockHandler());
    expect(r.addr).not.toBe('');
    r.cancel();
    expect(await r.done).toBe(Canceled);
  });

  it('health endpoint', async () => {
    const r = await startSse(new MockHandler());
    const resp = await fetch(`http://${r.addr}/health`);
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toBe('application/json');
    expect(await resp.text()).toBe('{"status":"ok"}');
  });

  it('messages endpoint: wrong method', async () => {
    const r = await startSse(new MockHandler());
    const resp = await fetch(`http://${r.addr}/messages/1`);
    expect(resp.status).toBe(405);
    expect(await resp.text()).toBe('Method not allowed\n');
  });

  it('messages endpoint: unknown client', async () => {
    const r = await startSse(new MockHandler());
    const resp = await fetch(`http://${r.addr}/messages/99999`, { method: 'POST', body: '{}' });
    expect(resp.status).toBe(404);
    expect(await resp.text()).toBe('Client not found\n');
  });

  it('messages endpoint: bad path', async () => {
    const r = await startSse(new MockHandler());
    const resp = await fetch(`http://${r.addr}/messages/notanumber`, { method: 'POST', body: '{}' });
    expect(resp.status).toBe(400);
    expect(await resp.text()).toBe('Invalid client ID\n');
  });

  it('sse endpoint: wrong method', async () => {
    const r = await startSse(new MockHandler());
    const resp = await fetch(`http://${r.addr}/sse`, { method: 'POST', body: '{}' });
    expect(resp.status).toBe(405);
  });

  it('full request flow', async () => {
    const handler = new EchoHandler();
    const r = await startSse(handler);
    const client = await SseTestClient.connect(r.addr);
    expect(client.endpoint).toMatch(new RegExp(`^http://${r.addr.replace(/\./g, '\\.')}/messages/\\d+$`));
    await client.sendRequest({ id: 1, method: 'test/echo', params: { hello: 'world' } });
    const resp = JSON.parse(await client.waitForResponse(5000)) as Response;
    expect(resp.jsonrpc).toBe('2.0');
    expect(resp).toEqual({ jsonrpc: '2.0', id: 1, result: { method: 'test/echo', received: true } });
    expect(handler.calls).toBe(1);
    r.cancel();
    expect(await r.done).toBe(Canceled);
  });

  it('multiple clients', async () => {
    const before = process.memoryUsage().heapUsed;
    const handler = new EchoHandler();
    const r = await startSse(handler);
    const clients = await Promise.all(Array.from({ length: 5 }, () => SseTestClient.connect(r.addr)));
    await Promise.all(clients.map((c, i) => c.sendRequest({ id: i + 1, method: `test/client${i}` })));
    for (const c of clients) await c.waitForResponse(5000);
    for (const c of clients) c.close();
    expect(handler.calls).toBe(5);
    r.cancel();
    await r.done;
    expect(process.memoryUsage().heapUsed).toBeLessThan(before + 50 * 1024 * 1024);
  });

  it('concurrent requests on one client', async () => {
    const r = await startSse(new EchoHandler());
    const client = await SseTestClient.connect(r.addr);
    await Promise.all(Array.from({ length: 20 }, (_, i) => client.sendRequest({ id: i, method: 'test/concurrent' })));
    let received = 0;
    for (; received < 20; received++) await client.waitForResponse(10_000);
    expect(received).toBe(20);
  });

  it('invalid JSON gets a parse error over the stream', async () => {
    const r = await startSse(new EchoHandler());
    const client = await SseTestClient.connect(r.addr);
    expect(await client.send('not json')).toBe(202);
    const errResp = JSON.parse(await client.waitForResponse(5000)) as Response;
    expect(errResp.id).toBeNull();
    expect(errResp.error?.code).toBe(-32700);
    expect(errResp.error?.message).toContain('parse error');
  });

  it('client disconnects are cleaned up', async () => {
    const r = await startSse(new EchoHandler());
    for (let i = 0; i < 5; i++) {
      const c = await SseTestClient.connect(r.addr);
      c.close();
      await new Promise((res) => setTimeout(res, 20));
    }
    await new Promise((res) => setTimeout(res, 100));
    expect((r.transport as unknown as { clients: Map<number, unknown> }).clients.size).toBe(0);
    r.cancel();
    expect(await r.done).toBe(Canceled);
  });

  it('graceful shutdown stops accepting connections', async () => {
    const r = await startSse(new EchoHandler());
    const client = await SseTestClient.connect(r.addr);
    await client.sendRequest({ id: 1, method: 'test/before_shutdown' });
    await client.waitForResponse(5000);
    client.close();
    r.cancel();
    expect(await r.done).toBe(Canceled);
    await expect(fetch(`http://${r.addr}/health`, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
  });

  it('memory under load', async () => {
    const before = process.memoryUsage().heapUsed;
    const r = await startSse(new EchoHandler());
    await Promise.all(
      Array.from({ length: 10 }, async (_, clientId) => {
        const client = await SseTestClient.connect(r.addr);
        for (let j = 0; j < 50; j++) {
          await client.sendRequest({ id: clientId * 1000 + j, method: 'test/load', params: { data: 'x'.repeat(100) } });
        }
        for (let j = 0; j < 50; j++) await client.waitForResponse(10_000);
        client.close();
      }),
    );
    expect(process.memoryUsage().heapUsed).toBeLessThan(before + 100 * 1024 * 1024);
  }, 30_000);
});
