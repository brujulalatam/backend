/**
 * Port of drun/test/testutil/container.go: helpers for the end-to-end tests that drive the built
 * CLI against a real Docker daemon. They only run with `DRUN_INTEGRATION=1`, a reachable daemon
 * and a built CLI (`npm run build -w apps/drun`).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect } from 'vitest';
import { drunBinaryBuilt, runDrunBinary, type CliResult } from '@test/support/cli';
import { integrationEnabled, onCleanup } from '@test/support/testutil';

export type ProjectLanguage = 'go' | 'python' | 'node' | 'rust' | 'odin' | '';

function command(cmd: string, args: string[], cwd?: string): { ok: boolean; output: string } {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/** `testutil.RequireDocker` folded into one flag: integration enabled, CLI built, daemon up. */
export const dockerReady: boolean =
  integrationEnabled && drunBinaryBuilt() && command('docker', ['info', '--format', '{{.ServerVersion}}']).ok;

/** `testutil.TempProject`: a temp project with the marker files of `lang`. */
export function tempProject(lang: ProjectLanguage): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'drun-test-'));
  const files: Record<Exclude<ProjectLanguage, ''>, Record<string, string>> = {
    go: { 'go.mod': 'module test\n\ngo 1.22\n', 'main.go': 'package main\n\nfunc main() {}\n' },
    python: { 'requirements.txt': '', 'main.py': '' },
    node: { 'package.json': '{"name":"test","version":"1.0.0"}' },
    rust: {
      'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/main.rs': 'fn main() {}\n',
    },
    odin: { 'main.odin': 'package main\n' },
  };
  if (lang !== '') {
    for (const [name, content] of Object.entries(files[lang])) {
      createHostFile(dir, name, content);
    }
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** `testutil.RunDrun`: runs the CLI and fails the test when it exits non-zero. */
export function runDrun(dir: string, ...args: string[]): string {
  const result = runDrunBinary(dir, ...args);
  expect(result.exitCode, `drun ${args.join(' ')} failed\nOutput: ${result.output}`).toBe(0);
  return result.output;
}

/** `testutil.RunDrunOutput`: runs the CLI and returns its combined output and exit code. */
export function runDrunOutput(dir: string, ...args: string[]): CliResult {
  return runDrunBinary(dir, ...args);
}

/** `testutil.RunDrunExpectError`: runs the CLI and fails the test when it succeeds. */
export function runDrunExpectError(dir: string, ...args: string[]): string {
  const result = runDrunBinary(dir, ...args);
  expect(result.exitCode, `expected drun ${args.join(' ')} to fail. Output: ${result.output}`).not.toBe(0);
  return result.output;
}

/** Container name prefix drun uses for a project directory (`drun-<base>`, lowercased). */
export function containerName(projectDir: string): string {
  return `drun-${basename(projectDir).replaceAll(' ', '-').toLowerCase()}`;
}

/** `testutil.GetContainerID`: id of the running container whose name contains `namePrefix`. */
export function getContainerId(namePrefix: string): string {
  const result = command('docker', ['ps', '-q', '--filter', `name=${namePrefix}`]);
  return result.ok ? (result.output.trim().split(/\s+/)[0] ?? '') : '';
}

/**
 * `testutil.CleanupContainersWithLabel`, scoped to one project: Go removed every
 * `drun.managed` container on the machine, which would also delete the user's own.
 */
export function cleanupProjectContainers(projectDir: string): void {
  const result = command('docker', [
    'ps',
    '-aq',
    '--filter',
    'label=drun.managed',
    '--filter',
    `name=${containerName(projectDir)}`,
  ]);
  for (const id of result.output.split(/\s+/).filter(Boolean)) {
    command('docker', ['rm', '-f', id]);
  }
}

/** Removes the snapshot images drun created for a project (`drun-snapshot/<container>`). */
export function cleanupProjectSnapshots(projectDir: string): void {
  const result = command('docker', ['images', '-q', `drun-snapshot/${containerName(projectDir)}*`]);
  for (const id of new Set(result.output.split(/\s+/).filter(Boolean))) {
    command('docker', ['rmi', '-f', id]);
  }
}

/** `testutil.ExecInContainer`. */
export function execInContainer(containerId: string, ...cmd: string[]): { ok: boolean; output: string } {
  return command('docker', ['exec', containerId, ...cmd]);
}

/** `testutil.InitGitRepo`. */
export function initGitRepo(dir: string): void {
  const init = command('git', ['init'], dir);
  expect(init.ok, `git init failed\n${init.output}`).toBe(true);
  command('git', ['-C', dir, 'config', 'user.email', 'test@test.com']);
  command('git', ['-C', dir, 'config', 'user.name', 'Test']);
}

/** `testutil.GitCheckout` (`git checkout -B <branch>`). */
export function gitCheckout(dir: string, branch: string): void {
  const result = command('git', ['checkout', '-B', branch], dir);
  expect(result.ok, `git checkout -B ${branch} failed\n${result.output}`).toBe(true);
}

/** `testutil.CreateHostFile`: writes `projectDir/relativePath` and returns its full path. */
export function createHostFile(projectDir: string, relativePath: string, content: string): string {
  const fullPath = join(projectDir, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, { mode: 0o644 });
  return fullPath;
}

/** `testutil.VerifyContainerSeesFile`. */
export function verifyContainerSeesFile(projectDir: string, containerPath: string): boolean {
  return runDrunOutput(projectDir, 'run', 'test', '-f', containerPath).exitCode === 0;
}

/** `testutil.WaitForPort`: polls `localhost:port` until it accepts a connection. */
export async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: 'localhost', port, timeout: 100 });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
      socket.once('timeout', () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (open) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/** `testutil.LSPInitialize`: sends an LSP `initialize` request and returns the server name. */
export function lspInitialize(port: number, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: 'localhost', port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timed out waiting for the LSP response'));
    }, timeoutMs);
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`failed to connect to LSP server: ${err.message}`));
    });
    socket.once('connect', () => {
      const request =
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":1,"rootUri":"file:///workspace","capabilities":{}}}';
      socket.write(`Content-Length: ${Buffer.byteLength(request)}\r\n\r\n${request}`);
    });
    socket.once('data', (data) => {
      clearTimeout(timer);
      socket.destroy();
      const response = data.toString('utf8');
      if (response.includes('"serverInfo"')) {
        if (response.includes('"name":"gopls"') || response.includes('"name": "gopls"')) {
          resolve('gopls');
          return;
        }
        if (response.includes('"name"')) {
          resolve('unknown');
          return;
        }
      }
      if (response.includes('"result"')) {
        resolve('unknown');
        return;
      }
      reject(new Error(`invalid LSP response: ${response}`));
    });
  });
}

/**
 * A temp project for one test: removed after the test together with its containers and
 * snapshot images (the `defer cleanup()` + `defer CleanupContainersWithLabel(t)` pair in Go).
 */
export function project(lang: ProjectLanguage): string {
  const { dir, cleanup } = tempProject(lang);
  onCleanup(() => {
    cleanupProjectContainers(dir);
    cleanupProjectSnapshots(dir);
    cleanup();
  });
  return dir;
}

/** Per-test timeout of the Docker suites: the first run of a preset pulls its image. */
export const INTEGRATION_TIMEOUT = 15 * 60_000;
