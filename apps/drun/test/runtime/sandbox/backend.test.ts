import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { sleep, withTimeout } from '@/common/context';
import { BufferWriter } from '@/common/writer';
import { BackendType, InstanceStatus, type RuntimeBackend } from '@/runtime/backend';
import { SandboxBackend, newSandboxBackend } from '@/runtime/sandbox/backend';
import { isWindows, onCleanup, tempDir } from '@test/support/testutil';

/** A backend in a temp dir, closed after the test (Go's `defer b.Close()`). */
function backend(): SandboxBackend {
  const b = new SandboxBackend(tempDir());
  onCleanup(() => void b.close());
  return b;
}

/**
 * Tests that run real processes rely on `sleep`, `sh`, `cat` and POSIX signals (SIGTERM, `trap`),
 * like the Go backend, which only builds on Unix (Setpgid).
 */
const unixOnly = it.skipIf(isWindows);

describe('SandboxBackend', () => {
  it('implements RuntimeBackend', () => {
    const b: RuntimeBackend = newSandboxBackend('');
    expect(b).toBeDefined();
  });

  it('is named sandbox', () => {
    expect(new SandboxBackend('').name()).toBe('sandbox');
  });

  it('has the sandbox type', () => {
    expect(new SandboxBackend('').type()).toBe(BackendType.Sandbox);
  });

  it('is always available', async () => {
    expect(await new SandboxBackend('').available()).toBe(true);
  });

  it('creates an instance', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-instance', command: ['echo', 'hello'] });
    expect(id).not.toBe('');
    const info = await b.inspect(id);
    expect(info.name).toBe('test-instance');
    expect(info.status).toBe(InstanceStatus.Created);
  });

  it('generates a default name', async () => {
    const b = backend();
    const id = await b.create({ command: ['echo', 'hello'] });
    const info = await b.inspect(id);
    expect(info.name).toBe(`sandbox-${id.slice(0, 8)}`);
  });

  unixOnly('starts and stops', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-start-stop', command: ['sleep', '60'] });
    await b.start(id);
    expect((await b.inspect(id)).status).toBe(InstanceStatus.Running);
    await b.stop(id, 5);
    await sleep(100);
    expect((await b.inspect(id)).status).not.toBe(InstanceStatus.Running);
  });

  unixOnly('removes a running instance', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-remove', command: ['sleep', '60'] });
    await b.start(id);
    await b.remove(id);
    await expect(b.inspect(id)).rejects.toThrow();
  });

  unixOnly('execs a command', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-exec', command: ['sleep', '60'] });
    await b.start(id);
    const result = await b.exec(id, ['echo', 'hello world']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('hello world\n');
    await b.remove(id);
  });

  unixOnly('execs with a working directory, extra env and a stdout writer', async () => {
    const b = backend();
    const id = await b.create({
      name: 'test-exec-opts',
      command: ['sleep', '60'],
      env: { INSTANCE_VAR: 'from_instance' },
    });
    await b.start(id);
    const workDir = tempDir();
    writeFileSync(join(workDir, 'test.txt'), 'test content');
    const stdout = new BufferWriter();
    const result = await b.exec(id, ['cat', 'test.txt'], {
      workingDir: workDir,
      stdout,
      env: ['EXEC_VAR=from_exec'],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('test content');
    expect(stdout.toString()).toBe('test content');
    await b.remove(id);
  });

  unixOnly('reports the exit code of a failed command', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-exec-fail', command: ['sleep', '60'] });
    await b.start(id);
    const result = await b.exec(id, ['sh', '-c', 'exit 42']);
    expect(result.exitCode).toBe(42);
    await b.remove(id);
  });

  it('always has images', async () => {
    expect(await new SandboxBackend('').hasImage('any-image')).toBe(true);
  });

  it('pulls images as a no-op', async () => {
    await expect(new SandboxBackend('').pullImage('any-image')).resolves.toBeUndefined();
  });

  unixOnly('closes every instance', async () => {
    const b = new SandboxBackend(tempDir());
    for (let i = 0; i < 3; i++) {
      const id = await b.create({ name: `test-close-${String.fromCharCode(97 + i)}`, command: ['sleep', '60'] });
      await b.start(id);
    }
    await b.close();
    expect(b.list()).toHaveLength(0);
  });

  it('lists instances', async () => {
    const b = backend();
    for (let i = 0; i < 3; i++) {
      await b.create({ name: `test-list-${String.fromCharCode(97 + i)}`, command: ['sleep', '60'] });
    }
    expect(b.list()).toHaveLength(3);
  });

  it('fails to inspect a missing instance', async () => {
    await expect(backend().inspect('nonexistent')).rejects.toThrow('instance "nonexistent" not found');
  });

  it('fails to start a missing instance', async () => {
    await expect(backend().start('nonexistent')).rejects.toThrow('instance "nonexistent" not found');
  });

  it('fails to stop a missing instance', async () => {
    await expect(backend().stop('nonexistent', 5)).rejects.toThrow('instance "nonexistent" not found');
  });

  it('fails to remove a missing instance', async () => {
    await expect(backend().remove('nonexistent')).rejects.toThrow('instance "nonexistent" not found');
  });

  it('fails to exec in a missing instance', async () => {
    await expect(backend().exec('nonexistent', ['echo'])).rejects.toThrow('instance "nonexistent" not found');
  });

  unixOnly('starts idempotently', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-start-twice', command: ['sleep', '60'] });
    await b.start(id);
    await expect(b.start(id)).resolves.toBeUndefined();
  });

  unixOnly('execs interactively', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-exec-interactive', command: ['sleep', '60'] });
    await b.start(id);
    const stdout = new BufferWriter();
    await b.execInteractive(id, ['echo', 'interactive'], { stdin: Readable.from([]), stdout, stderr: stdout });
    expect(stdout.toString()).toBe('interactive\n');
    await b.remove(id);
  });

  it('fails to exec interactively in a missing instance', async () => {
    await expect(backend().execInteractive('nonexistent', ['echo'])).rejects.toThrow(
      'instance "nonexistent" not found',
    );
  });

  unixOnly('execs interactively with instance and exec env', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-exec-env', command: ['sleep', '60'], env: { TEST_VAR: 'from_spec' } });
    await b.start(id);
    const stdout = new BufferWriter();
    await b.execInteractive(id, ['sh', '-c', 'echo $TEST_VAR $EXEC_VAR'], { stdout, env: ['EXEC_VAR=from_exec'] });
    expect(stdout.toString()).toBe('from_spec from_exec\n');
    await b.remove(id);
  });

  unixOnly('kills after the stop timeout', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-stop-timeout', command: ['sleep', '60'] });
    await b.start(id);
    await b.stop(id, 1);
    await sleep(200);
    expect((await b.inspect(id)).status).not.toBe(InstanceStatus.Running);
  });

  it('stops a created instance as a no-op', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-stop-not-running', command: ['sleep', '60'] });
    await expect(b.stop(id, 1)).resolves.toBeUndefined();
  });

  unixOnly('kills when the stop signal is cancelled', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-stop-ctx-cancel', command: ['sh', '-c', "trap '' TERM; sleep 60"] });
    await b.start(id);
    // Give sh time to install the trap before SIGTERM arrives.
    await sleep(100);
    const { signal, cancel } = withTimeout(100);
    try {
      // Either a deadline error or success is acceptable, as in Go.
      await b.stop(id, 10, signal).catch((err: unknown) => {
        expect(String(err)).toMatch(/context deadline exceeded/);
      });
    } finally {
      cancel();
    }
    await b.remove(id);
  });

  it('copies labels on inspect', async () => {
    const b = backend();
    const id = await b.create({
      name: 'test-labels',
      command: ['sleep', '60'],
      labels: { app: 'test', version: '1.0' },
    });
    const info = await b.inspect(id);
    expect(info.labels?.app).toBe('test');
    expect(info.labels?.version).toBe('1.0');
  });

  unixOnly('reports a process that exited as stopped', async () => {
    const b = backend();
    const id = await b.create({ name: 'test-inspect-exited', command: ['sh', '-c', 'exit 0'] });
    await b.start(id);
    await sleep(200);
    expect((await b.inspect(id)).status).not.toBe(InstanceStatus.Running);
  });

  unixOnly('passes the instance env to exec', async () => {
    const b = backend();
    const id = await b.create({
      name: 'test-env',
      command: ['sleep', '60'],
      env: { MY_VAR: 'my_value', OTHER_VAR: 'other_value' },
    });
    await b.start(id);
    const result = await b.exec(id, ['sh', '-c', 'echo $MY_VAR']);
    expect(result.stdout).toBe('my_value\n');
    await b.remove(id);
  });
});
