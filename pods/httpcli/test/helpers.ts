import { Readable, Writable } from 'node:stream';
import type { ExecFn } from '@/exec';
import { servePod } from '@/pod';

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
}

export interface RunResult {
  lines: string[];
  stderr: string;
  exitCodes: number[];
}

function collector(chunks: string[]): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
}

export async function runPodLines(input: string | string[], options: RunOptions = {}): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const exitCodes: number[] = [];
  const text = Array.isArray(input) ? input.map((line) => `${line}\n`).join('') : input;
  await servePod({
    input: Readable.from([Buffer.from(text, 'utf8')]),
    output: collector(out),
    errorOutput: collector(err),
    env: options.env ?? { HTTPCLI_BIN: '/usr/local/bin/http' },
    exec: options.exec,
    exit: (code) => exitCodes.push(code),
  });
  return {
    lines: out
      .join('')
      .split('\n')
      .filter((line) => line.length > 0),
    stderr: err.join(''),
    exitCodes,
  };
}

export interface ExecCall {
  file: string;
  args: string[];
}

export function fakeExec(calls: ExecCall[], result = { exitCode: 0, stdout: '{"status":200}', stderr: '' }): ExecFn {
  return async (file, args) => {
    calls.push({ file, args });
    return result;
  };
}
