import { isatty, ReadStream, WriteStream } from 'node:tty';

/** `tty.ErrNotTerminal`. */
export class NotTerminalError extends Error {
  constructor() {
    super('not a terminal');
    this.name = 'NotTerminalError';
  }
}

/** Terminal dimensions (`tty.Size`). */
export interface Size {
  rows: number;
  cols: number;
}

const STDIN_FD = 0;
const STDOUT_FD = 1;
const STDERR_FD = 2;

/**
 * Port of Go's `tty.TTY`. Go wraps `*os.File` values; Node works with file descriptors, so
 * `in`/`out` are fds (0 and 1 by default).
 */
export class TTY {
  private rawEnabled = false;
  private rawStream: ReadStream | undefined;

  constructor(
    readonly input: number = STDIN_FD,
    readonly output: number = STDOUT_FD,
  ) {}

  /** `tty.NewFromFiles`. */
  static fromFiles(input: number, output: number): TTY {
    return new TTY(input, output);
  }

  /** Go's `In` field. */
  get in(): number {
    return this.input;
  }

  /** Go's `Out` field. */
  get out(): number {
    return this.output;
  }

  isTerminal(): boolean {
    return isatty(this.input);
  }

  /** Terminal size of `out`; a zero size when `in` is not a terminal. */
  size(): Size {
    if (!this.isTerminal()) {
      return { rows: 0, cols: 0 };
    }
    let columns: number | undefined;
    let rows: number | undefined;
    if (this.output === STDOUT_FD && process.stdout.isTTY) {
      columns = process.stdout.columns;
      rows = process.stdout.rows;
    } else if (this.output === STDERR_FD && process.stderr.isTTY) {
      columns = process.stderr.columns;
      rows = process.stderr.rows;
    } else if (isatty(this.output)) {
      const [width, height] = new WriteStream(this.output).getWindowSize();
      columns = width;
      rows = height;
    } else {
      throw new Error('inappropriate ioctl for device');
    }
    return { rows: rows ?? 0, cols: columns ?? 0 };
  }

  /** Puts `in` into raw mode; the first call remembers the state to restore. */
  setRaw(): void {
    if (!this.isTerminal()) {
      throw new NotTerminalError();
    }
    const stream = this.readStream();
    stream.setRawMode(true);
    this.rawEnabled = true;
  }

  /** Restores the state saved by `setRaw`; a no-op when raw mode was never enabled. */
  restore(): void {
    if (!this.rawEnabled) {
      return;
    }
    this.readStream().setRawMode(false);
    this.rawEnabled = false;
  }

  private readStream(): ReadStream {
    if (this.input === STDIN_FD && process.stdin.isTTY) {
      return process.stdin;
    }
    this.rawStream ??= new ReadStream(this.input);
    return this.rawStream;
  }
}

/** `tty.New()`: stdin/stdout. */
export function newTTY(): TTY {
  return new TTY();
}

/** Reports whether stdin is a terminal (`tty.IsTTY`). */
export function isTTY(): boolean {
  return new TTY().isTerminal();
}

/** Terminal size of stdout (`tty.GetSize`). */
export function getSize(): Size {
  return new TTY().size();
}
