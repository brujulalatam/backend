import { createInterface } from 'node:readline';

/** Returned by {@link LineReader.next} when the wait timed out. */
export const TIMED_OUT = Symbol('timed-out');

/**
 * Reads the pod's stdin line by line.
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

/** The main loop: one request at a time, in order, until stdin ends. */
export async function serve(reader: LineReader, handle: (line: string) => Promise<void>): Promise<void> {
  for (;;) {
    const line = await reader.next();
    if (line === null || line === TIMED_OUT) break;
    await handle(line);
  }
}

