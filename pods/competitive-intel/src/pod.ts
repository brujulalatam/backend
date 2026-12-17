import { MODEL } from '@/config';
import { processRequest } from '@/handler';
import { type ChatClient, createClient } from '@/llm';
import { InterPodClient, LineReader, type LineWriter, serve } from '@/runtime';

export interface PodOptions {
  input: NodeJS.ReadableStream;
  write: LineWriter;
  client: ChatClient;
  model?: string;
  interPodTimeoutMs?: number;
}

/** Serves JSON-RPC requests from `input` until it ends. */
export async function startPod(options: PodOptions): Promise<void> {
  const reader = new LineReader(options.input);
  const inbound: string[] = [];
  const pods = new InterPodClient(reader, options.write, inbound, options.interPodTimeoutMs);
  const ctx = { client: options.client, pods, model: options.model ?? MODEL };
  await serve(reader, inbound, (line) => processRequest(ctx, line, options.write));
}

/** The process entry point: stdin/stdout, exit 0 once stdin closes. */
export function runPod(): void {
  const write: LineWriter = (line) => {
    process.stdout.write(`${line}\n`);
  };
  startPod({ input: process.stdin, write, client: createClient() }).then(
    () => process.stdout.write('', () => process.exit(0)),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      process.exit(1);
    },
  );
}
