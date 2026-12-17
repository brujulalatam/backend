#!/usr/bin/env node
import { runCli } from '@/cli/bootstrap';

/**
 * A closed pipe (`drun --help | head -1`) ends drun quietly, like the SIGPIPE a Go binary gets,
 * instead of crashing with an unhandled EPIPE.
 */
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') {
      process.exit(0);
    }
    throw err;
  });
}

/** Waits until everything written to stdout/stderr is flushed (pipes are async on some platforms). */
function flush(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.destroyed || !stream.writable) {
      resolve();
      return;
    }
    stream.write('', () => resolve());
  });
}

const exitCode = await runCli(process.argv);
await Promise.all([flush(process.stdout), flush(process.stderr)]);
process.exit(exitCode);
