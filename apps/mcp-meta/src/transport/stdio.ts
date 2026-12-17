import type { Context } from '@/common/context';
import { goMarshal, goUnmarshal } from '@/common/go-json';
import type { Logger } from '@/common/logger';
import { CodeParseError, parseRequest, responseToJSON, type Request, type Response } from '@/jsonrpc/jsonrpc';
import { readLines } from '@/supervisor/pod';
import type { RpcHandler, Transport } from '@/transport/transport';

/** Newline-delimited JSON-RPC over stdin/stdout, one request at a time (Go: StdioTransport). */
export class StdioTransport implements Transport {
  private logger?: Logger;
  private started = false;
  private closed = false;

  constructor(
    private readonly stdin: NodeJS.ReadableStream = process.stdin,
    private readonly stdout: NodeJS.WritableStream = process.stdout,
  ) {
    // Go logs a failed Encode and keeps serving; an unhandled stream error would crash the process instead.
    this.stdout.on('error', (err: Error) => this.logger?.error('failed to write response', { error: err.message }));
  }

  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  start(ctx: Context, handler: RpcHandler): Promise<void> {
    this.started = true;
    return new Promise((resolve, reject) => {
      let queue: Promise<void> = Promise.resolve();
      let finished = false;
      const finish = (err?: Error) => {
        if (finished) return;
        finished = true;
        if (err) reject(err);
        else resolve();
      };
      ctx.signal.addEventListener('abort', () => finish(ctx.err()), { once: true });
      readLines(
        this.stdin,
        1024 * 1024,
        (line) => {
          if (line === '') return;
          queue = queue.then(() => (ctx.done() ? undefined : this.processLine(ctx, handler, line)));
        },
        (err) => {
          queue.then(() => finish(err), () => finish(err));
        },
      );
      this.stdin.on('end', () => {
        queue.then(
          () => finish(),
          () => finish(),
        );
      });
      this.stdin.on('error', (err: Error) => finish(err));
    });
  }

  async processLine(ctx: Context, handler: RpcHandler, line: string): Promise<void> {
    let req: Request;
    try {
      req = parseRequest(goUnmarshal(line));
    } catch (err) {
      this.sendResponse({ jsonrpc: '2.0', id: null, error: { code: CodeParseError, message: 'parse error: ' + (err as Error).message } });
      return;
    }
    let resp: Response | undefined;
    try {
      resp = await handler.handle(ctx, req);
    } catch (err) {
      this.logger?.error('handler error', { error: (err as Error).message });
      return;
    }
    if (resp) this.sendResponse(resp);
  }

  private sendResponse(resp: Response): void {
    if (!this.started || this.closed) return;
    try {
      this.stdout.write(goMarshal(responseToJSON(resp)) + '\n');
    } catch (err) {
      this.logger?.error('failed to write response', { error: (err as Error).message });
    }
  }

  async shutdown(_ctx: Context): Promise<void> {
    this.closed = true;
  }
}
