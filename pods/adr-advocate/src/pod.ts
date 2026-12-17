import { handleRequest } from '@/agent';
import { decodeRequest, goJson } from '@/gojson';
import { loadLlmConfig } from '@/llm';
import { createLineWriter, LineTooLongError, readLines } from '@/stdio';

export interface PodOptions {
  input?: AsyncIterable<unknown> | Iterable<unknown>;
  output?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
}

/** Serves requests one at a time, in arrival order, until stdin closes. */
export async function servePod(options: PodOptions = {}): Promise<void> {
  const write = createLineWriter(options.output ?? process.stdout);
  const config = loadLlmConfig(options.env ?? process.env);
  try {
    for await (const line of readLines(options.input ?? process.stdin)) {
      const request = decodeRequest(line);
      if (!request) continue;
      await write(goJson(await handleRequest(request, config)));
    }
  } catch (error) {
    // The Go scanner stops on an oversized line and the pod exits normally.
    if (!(error instanceof LineTooLongError)) throw error;
  }
}

export function runPod(): void {
  servePod().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  });
}
