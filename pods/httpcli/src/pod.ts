import { runCommand, type ExecFn } from '@/exec';
import { goJson } from '@/godecode';
import { CodeParseError, decodeLine, handleRequest, type HttpcliContext } from '@/handlers';
import { findHttpcli } from '@/lookpath';
import { createLineWriter, LineTooLongError, readLines } from '@/stdio';

export interface PodOptions {
  input?: AsyncIterable<unknown> | Iterable<unknown>;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  /** Called with the exit code on `shutdown` (0) and on an unreadable input (1); defaults to process.exit. */
  exit?: (code: number) => void;
}

/** Serves requests one at a time, in arrival order, until stdin closes or `shutdown` arrives. */
export async function servePod(options: PodOptions = {}): Promise<void> {
  const write = createLineWriter(options.output ?? process.stdout);
  const writeError = createLineWriter(options.errorOutput ?? process.stderr);
  const exit = options.exit ?? ((code: number) => process.exit(code));
  // Resolved once at startup, like the Go pod's init().
  const context: HttpcliContext = {
    httpcliPath: findHttpcli(options.env ?? process.env),
    exec: options.exec ?? runCommand,
  };

  try {
    for await (const line of readLines(options.input ?? process.stdin)) {
      if (line === '') continue;
      const decoded = decodeLine(line);
      if ('error' in decoded) {
        await write(goJson({ jsonrpc: '2.0', id: null, error: { code: CodeParseError, message: `Parse error: ${decoded.error}` } }));
        continue;
      }
      const outcome = await handleRequest(decoded.request, context);
      await write(goJson(outcome.response));
      if (outcome.exit) {
        exit(0);
        return;
      }
    }
  } catch (error) {
    if (!(error instanceof LineTooLongError)) throw error;
    await writeError(`Error reading input: ${error.message}`);
    exit(1);
  }
}

export function runPod(): void {
  servePod().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  });
}
