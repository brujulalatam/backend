import { createInterface } from 'node:readline';
import { isDict, pyGet, pyStr, pyStrip, pyTruthy } from '@/py';

/** Returned by {@link LineReader.next} when the wait timed out. */
export const TIMED_OUT = Symbol('timed-out');

/**
 * Reads the pod's stdin line by line. The main loop and an inter-pod call both
 * pull from it, exactly like the original read `sys.stdin` from both places.
 */
export class LineReader {
  private readonly buffered: string[] = [];
  private ended = false;
  private waiter: ((line: string | null) => void) | null = null;

  constructor(input: NodeJS.ReadableStream) {
    const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
    lines.on('line', (line) => this.push(line));
    lines.on('close', () => {
      this.ended = true;
      this.deliver(null);
    });
  }

  /** The next line, `null` at end of input, or {@link TIMED_OUT}. */
  next(timeoutMs?: number): Promise<string | null | typeof TIMED_OUT> {
    const line = this.buffered.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      this.waiter = (value) => {
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.waiter = null;
          resolve(TIMED_OUT);
        }, Math.max(0, timeoutMs));
      }
    });
  }

  private push(line: string): void {
    if (this.waiter) this.deliver(line);
    else this.buffered.push(line);
  }

  private deliver(line: string | null): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.(line);
  }
}

/** Writes one line to the pod's stdout. */
export type LineWriter = (line: string) => void;

/**
 * The main loop: one request at a time, in order. Requests that arrived while
 * an inter-pod call was waiting for its answer are handled right after the
 * request that made the call.
 */
export async function serve(
  reader: LineReader,
  inbound: string[],
  handle: (line: string) => Promise<void>,
): Promise<void> {
  for (;;) {
    const line = await reader.next();
    if (line === null || line === TIMED_OUT) break;
    await handle(line);
    while (inbound.length > 0) {
      await handle(inbound.shift() as string);
    }
  }
}

/** How long an inter-pod call waits for mcp-meta's answer. */
export const INTER_POD_TIMEOUT_MS = 30_000;

/**
 * Calls another pod through mcp-meta: writes a `__mcp_meta_call__` request on
 * stdout and reads stdin until the answer with the same id arrives. Lines that
 * are not that answer are queued for the main loop.
 */
export class InterPodClient {
  private nextId = 10000;

  constructor(
    private readonly reader: LineReader,
    private readonly write: LineWriter,
    private readonly inbound: string[],
    private readonly timeoutMs: number = INTER_POD_TIMEOUT_MS,
  ) {}

  async call(podTool: string, args: Record<string, unknown>): Promise<unknown> {
    this.nextId += 1;
    const rid = this.nextId;
    const request = {
      jsonrpc: '2.0',
      id: rid,
      method: '__mcp_meta_call__',
      params: { tool: podTool, args },
    };
    this.write(JSON.stringify(request));

    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const raw = await this.reader.next(deadline - Date.now());
      if (raw === TIMED_OUT) break;
      if (raw === null) return { error: 'stdin closed' };
      const line = pyStrip(raw);
      if (!line) continue;

      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }

      if (pyGet(message, 'id') === rid) {
        const msg = message as Record<string, unknown>;
        if ('error' in msg && pyTruthy(msg.error)) {
          const err = msg.error;
          if (isDict(err)) return { error: pyGet(err, 'message', pyStr(err)) };
          return { error: pyStr(err) };
        }
        return pyGet(msg, 'result', {});
      }

      // Not our answer: a new request from mcp-meta, handled after this one.
      this.inbound.push(line);
    }
    return { error: 'timeout waiting for inter-pod response' };
  }

  /** {@link call}, with `{}` instead of any failure. */
  async callSafe(podTool: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      const result = await this.call(podTool, args);
      if (isDict(result) && 'error' in result) return {};
      return result;
    } catch {
      return {};
    }
  }
}
