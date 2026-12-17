import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import { runCli } from '@/cli/bootstrap';

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** stdout followed by stderr, like Go's `CombinedOutput` for sequential writes. */
  output: string;
}

/**
 * Runs the drun CLI in-process (the equivalent of cobra's `cmd.SetArgs(...)` + `Execute()`),
 * capturing stdout/stderr. `cwd` switches the working directory for the call.
 */
export async function runDrunInProcess(args: string[], cwd?: string): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const capture =
    (sink: (text: string) => void) =>
    (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
      sink(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      const callback = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined;
      callback?.();
      return true;
    };
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(capture((text) => (stdout += text)));
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(capture((text) => (stderr += text)));
  const previousCwd = process.cwd();
  try {
    if (cwd) {
      process.chdir(cwd);
    }
    const exitCode = await runCli(['node', 'drun', ...args]);
    return { exitCode, stdout, stderr, output: stdout + stderr };
  } finally {
    process.chdir(previousCwd);
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

/** Path of the built CLI (`npm run build -w apps/drun`), used by the Docker integration tests. */
export const DRUN_BINARY = process.env.DRUN_BINARY ?? fileURLToPath(new URL('../../dist/main.js', import.meta.url));

/** True when the built CLI exists. */
export function drunBinaryBuilt(): boolean {
  return existsSync(DRUN_BINARY);
}

/** Runs the built CLI as a child process (Go `testutil.RunDrunOutput`). */
export function runDrunBinary(dir: string, ...args: string[]): CliResult {
  const result = spawnSync(process.execPath, [DRUN_BINARY, ...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 10 * 60_000,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  return { exitCode: result.status ?? 1, stdout, stderr, output: stdout + stderr };
}
