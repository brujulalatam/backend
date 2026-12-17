import { Readable, Writable } from 'node:stream';
import { servePod } from '@/pod';

export async function runLines(input: string | string[], env: NodeJS.ProcessEnv = {}): Promise<string[]> {
  const chunks: string[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  const text = Array.isArray(input) ? input.map((line) => `${line}\n`).join('') : input;
  await servePod({ input: Readable.from([Buffer.from(text, 'utf8')]), output, env });
  return chunks
    .join('')
    .split('\n')
    .filter((line) => line.length > 0);
}

export interface FetchCall {
  url: string;
  init: RequestInit;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

export function completion(content: string, promptTokens = 11, completionTokens = 22): Response {
  return jsonResponse({
    choices: [{ message: { role: 'assistant', content } }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
  });
}
