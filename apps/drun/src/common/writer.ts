/** Go `io.Writer`: anything with a `write` method (process.stdout, sockets, buffers). */
export interface Writer {
  write(chunk: string | Uint8Array): unknown;
}

/** `bytes.Buffer` used as a writer. */
export class BufferWriter implements Writer {
  private readonly chunks: Buffer[] = [];

  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
    return true;
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }

  toString(): string {
    return this.toBuffer().toString('utf8');
  }

  get length(): number {
    return this.chunks.reduce((total, chunk) => total + chunk.length, 0);
  }
}

/** `io.MultiWriter`. */
export class MultiWriter implements Writer {
  private readonly writers: Writer[];

  constructor(...writers: Writer[]) {
    this.writers = writers;
  }

  write(chunk: string | Uint8Array): boolean {
    for (const writer of this.writers) {
      writer.write(chunk);
    }
    return true;
  }
}

/** `io.Discard`. */
export const discard: Writer = {
  write: () => true,
};

/** `fmt.Print` to stdout. */
export function print(text: string): void {
  process.stdout.write(text);
}

/** `fmt.Println` to stdout. */
export function println(text = ''): void {
  process.stdout.write(`${text}\n`);
}
