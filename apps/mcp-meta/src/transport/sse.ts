import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Context } from '@/common/context';
import { goMarshal, httpError, goUnmarshal } from '@/common/go-json';
import type { Logger } from '@/common/logger';
import { CodeParseError, parseRequest, responseToJSON, type Request } from '@/jsonrpc/jsonrpc';
import type { RpcHandler, Transport } from '@/transport/transport';

interface SseClient {
  id: number;
  handler: RpcHandler;
  res: ServerResponse;
  endpoint: string;
  closed: boolean;
}

/** MCP over Server-Sent Events: GET /sse streams, POST /messages/<id> submits (Go: SSETransport). */
export class SseTransport implements Transport {
  private server?: Server;
  private logger?: Logger;
  private readonly clients = new Map<number, SseClient>();
  private clientId = 0;
  private address = '';

  constructor(
    private readonly host: string,
    private readonly port: number,
  ) {}

  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  addr(): string {
    return this.address;
  }

  start(ctx: Context, handler: RpcHandler): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.route(req, res, handler));
      this.server = server;
      server.once('error', (err) => reject(new Error(`listen: ${err.message}`)));
      server.listen(this.port, this.host, () => {
        const a = server.address() as AddressInfo;
        this.address = a.family === 'IPv6' ? `[${a.address}]:${a.port}` : `${a.address}:${a.port}`;
        server.removeAllListeners('error');
        server.on('error', (err) => reject(err));
      });
      ctx.signal.addEventListener(
        'abort',
        () => {
          void this.closeServer().then(() => reject(ctx.err()));
        },
        { once: true },
      );
    });
  }

  private route(req: IncomingMessage, res: ServerResponse, handler: RpcHandler): void {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/sse') return this.handleSse(req, res, handler);
    if (path.startsWith('/messages/')) {
      void this.handleMessage(req, res, path);
      return;
    }
    if (path === '/messages') {
      // Go's ServeMux redirects a subtree pattern's bare path to the trailing-slash form.
      const query = (req.url ?? '').includes('?') ? (req.url ?? '').slice((req.url ?? '').indexOf('?')) : '';
      res.setHeader('Location', '/messages/' + query);
      res.statusCode = 301;
      if (req.method === 'GET' || req.method === 'HEAD') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<a href="/messages/${query}">Moved Permanently</a>.\n\n`);
      } else {
        res.end();
      }
      return;
    }
    if (path === '/health') {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"status":"ok"}');
      return;
    }
    httpError(res, '404 page not found', 404);
  }

  private handleSse(req: IncomingMessage, res: ServerResponse, handler: RpcHandler): void {
    if (req.method !== 'GET') {
      httpError(res, 'Method not allowed', 405);
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.statusCode = 200;
    const id = ++this.clientId;
    const client: SseClient = { id, handler, res, endpoint: `http://${this.addr()}/messages/${id}`, closed: false };
    this.clients.set(id, client);
    res.write(`data: ${goMarshal({ endpoint: client.endpoint })}\n\n`);
    req.on('close', () => {
      client.closed = true;
      this.clients.delete(id);
    });
  }

  private async handleMessage(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (req.method !== 'POST') {
      httpError(res, 'Method not allowed', 405);
      return;
    }
    const m = /^\/messages\/([+-]?\d+)/.exec(path);
    if (!m) {
      httpError(res, 'Invalid client ID', 400);
      return;
    }
    const client = this.clients.get(Number(m[1]));
    if (!client) {
      httpError(res, 'Client not found', 404);
      return;
    }
    let body: string;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      body = Buffer.concat(chunks).toString('utf8');
    } catch {
      httpError(res, 'Failed to read body', 400);
      return;
    }
    let rpcReq: Request;
    try {
      rpcReq = parseRequest(goUnmarshal(body));
    } catch (err) {
      this.send(client, goMarshal(responseToJSON({ jsonrpc: '2.0', id: null, error: { code: CodeParseError, message: 'parse error: ' + (err as Error).message } })));
      res.statusCode = 202;
      res.end();
      return;
    }
    void (async () => {
      const [ctx, cancel] = Context.background().withTimeout(30_000);
      try {
        const resp = await client.handler.handle(ctx, rpcReq);
        if (!resp) return;
        this.send(client, goMarshal(responseToJSON(resp)));
      } catch (err) {
        this.logger?.error('handler error', { error: (err as Error).message });
      } finally {
        cancel();
      }
    })();
    res.statusCode = 202;
    res.end();
  }

  private send(client: SseClient, data: string): void {
    if (client.closed) return;
    client.res.write(`data: ${data}\n\n`);
  }

  private closeServer(): Promise<void> {
    for (const client of this.clients.values()) {
      client.closed = true;
      client.res.end();
    }
    this.clients.clear();
    const server = this.server;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  async shutdown(_ctx: Context): Promise<void> {
    await this.closeServer();
  }
}
