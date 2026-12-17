import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect } from 'vitest';

/**
 * Port of `internal/testutil`: temp directories and env overrides that are cleaned up after
 * each test (Go's `t.Cleanup`).
 */

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      cleanup?.();
    } catch {
      // Best effort, like os.RemoveAll in t.Cleanup.
    }
  }
});

/** Registers a function to run after the current test (`t.Cleanup`). */
export function onCleanup(fn: () => void): void {
  cleanups.push(fn);
}

/** `testutil.TempDir`: a fresh `drun-test-*` directory removed after the test. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'drun-test-'));
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** `testutil.TempFile`: a file named `testfile` in a fresh temp directory. */
export function tempFile(content: string): string {
  const path = join(tempDir(), 'testfile');
  writeFileSync(path, content, { mode: 0o644 });
  return path;
}

/** `testutil.TempFileInDir`: writes `dir/name`, creating parent directories. */
export function tempFileInDir(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o644 });
  return path;
}

/** `testutil.SetEnv`: sets an env var for the duration of the test. */
export function setEnv(key: string, value: string): void {
  const existed = Object.prototype.hasOwnProperty.call(process.env, key);
  const old = process.env[key];
  process.env[key] = value;
  onCleanup(() => {
    if (existed) {
      process.env[key] = old;
    } else {
      delete process.env[key];
    }
  });
}

/** `testutil.UnsetEnv`: removes an env var for the duration of the test. */
export function unsetEnv(key: string): void {
  const existed = Object.prototype.hasOwnProperty.call(process.env, key);
  const old = process.env[key];
  delete process.env[key];
  onCleanup(() => {
    if (existed) {
      process.env[key] = old;
    }
  });
}

/** `testutil.CreateSocket`: creates an empty placeholder file (not a real socket). */
export function createSocket(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '', { mode: 0o600 });
}

export function assertFileExists(path: string): void {
  expect(existsSync(path), `expected file to exist at ${path}`).toBe(true);
}

export function assertFileNotExists(path: string): void {
  expect(existsSync(path), `expected file to not exist at ${path}`).toBe(false);
}

export function assertFileContains(path: string, expected: string): void {
  expect(readFileSync(path, 'utf8')).toBe(expected);
}

export function writeFile(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o644 });
}

/** True when Docker-backed tests are enabled (`DRUN_INTEGRATION=1`). */
export const integrationEnabled = process.env.DRUN_INTEGRATION === '1';

/** True on Windows, where Unix sockets, signals and `/bin/sh` behave differently. */
export const isWindows = process.platform === 'win32';
