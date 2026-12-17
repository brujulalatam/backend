/**
 * Line framing for the pod protocol, matching Go's bufio.Scanner with a 1 MiB buffer: lines end at '\n', a trailing
 * '\r' is dropped, and a line that does not fit in the buffer stops the reader.
 */
export const MAX_LINE_BYTES = 1024 * 1024;

export class LineTooLongError extends Error {
  constructor() {
    super('bufio.Scanner: token too long');
    this.name = 'LineTooLongError';
  }
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk), 'utf8');
}

function decodeLine(buffer: Buffer, start: number, end: number): string {
  let stop = end;
  if (stop > start && buffer[stop - 1] === 0x0d) stop -= 1;
  return buffer.toString('utf8', start, stop);
}

export async function* readLines(
  input: AsyncIterable<unknown> | Iterable<unknown>,
  maxLineBytes: number = MAX_LINE_BYTES,
): AsyncGenerator<string> {
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of input) {
    const data = toBuffer(chunk);
    pending = pending.length > 0 ? Buffer.concat([pending, data]) : data;
    let start = 0;
    let newline = pending.indexOf(0x0a, start);
    while (newline !== -1) {
      // The line plus its '\n' must fit in the scanner buffer.
      if (newline - start >= maxLineBytes) throw new LineTooLongError();
      yield decodeLine(pending, start, newline);
      start = newline + 1;
      newline = pending.indexOf(0x0a, start);
    }
    pending = pending.subarray(start);
    if (pending.length >= maxLineBytes) throw new LineTooLongError();
  }
  if (pending.length > 0) yield decodeLine(pending, 0, pending.length);
}

export type LineWriter = (text: string) => Promise<void>;

/** Writes one line and resolves once the stream accepted it, so answers keep their order and flush before exit. */
export function createLineWriter(output: NodeJS.WritableStream): LineWriter {
  return (text) =>
    new Promise<void>((resolve) => {
      output.write(`${text}\n`, () => resolve());
    });
}
