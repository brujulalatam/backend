import { createInterface } from 'node:readline';

/** Returning 'exit' ends the process (code 0) right after the line, skipping any queued lines. */
export type LineHandler = (line: string) => Promise<void | 'exit'> | void | 'exit';

/** Writes one JSON-RPC message as a single line on stdout. */
export function writeLine(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** Exits once everything already written to stdout has been flushed. */
export function exitAfterFlush(code: number): void {
  process.stdout.write('', () => process.exit(code));
}

function describeError(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/**
 * Reads stdin line by line and hands every line to `handle`, strictly one at a time and in order (the
 * Python pods processed requests synchronously). `ready` runs first; lines that arrive meanwhile wait.
 * An exception escaping `handle` ends the process with code 1, as an uncaught Python exception did; EOF
 * ends it with code 0 after the queued lines are done.
 */
export function runLineLoop(handle: LineHandler, ready: Promise<void> = Promise.resolve()): void {
  let dead = false;
  const fatal = (error: unknown): void => {
    if (dead) return;
    dead = true;
    process.stderr.write(`${describeError(error)}\n`);
    exitAfterFlush(1);
  };

  let chain: Promise<void> = ready.catch(fatal);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  input.on('line', (line) => {
    chain = chain
      .then(async () => {
        if (dead) return;
        if ((await handle(line)) === 'exit') {
          dead = true;
          exitAfterFlush(0);
        }
      })
      .catch(fatal);
  });
  input.on('close', () => {
    void chain.then(() => {
      if (!dead) exitAfterFlush(0);
    });
  });
}
