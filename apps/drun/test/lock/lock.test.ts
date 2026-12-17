import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withCancel, withTimeout } from '@/common/context';
import { ContextCanceledError } from '@/common/errors';
import { MILLISECOND, SECOND } from '@/common/duration';
import { Lock, LockTimeoutError, processAlive } from '@/lock/lock';
import { assertFileExists, onCleanup, tempDir } from '@test/support/testutil';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A PID that belonged to a process that has already exited. */
function deadPid(): number {
  const result = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const pid = Number(result.stdout);
  expect(processAlive(pid)).toBe(false);
  return pid;
}

function lockPath(): string {
  return join(tempDir(), 'test.lock');
}

function held(lock: Lock): Lock {
  onCleanup(() => lock.release());
  return lock;
}

describe('lock', () => {
  it('AcquireLock', async () => {
    const path = lockPath();
    const lock = new Lock(path);
    await lock.acquire();
    assertFileExists(path);
    lock.release();
  });

  it('LockRelease', async () => {
    const path = lockPath();
    const lock = new Lock(path);
    await lock.acquire();
    lock.release();

    const lock2 = new Lock(path);
    await lock2.acquire();
    lock2.release();
  });

  it('LockBlocking', async () => {
    const path = lockPath();
    const lock1 = held(new Lock(path));
    await lock1.acquire();

    const { signal, cancel } = withTimeout(50);
    onCleanup(cancel);
    await expect(new Lock(path).acquire({ timeout: 50 * MILLISECOND }, signal)).rejects.toThrow();
  });

  it('LockNonBlocking', async () => {
    const path = lockPath();
    const lock1 = held(new Lock(path));
    await lock1.acquire();
    expect(new Lock(path).tryAcquire()).toBe(false);
  });

  it('LockWaitsAndAcquires', async () => {
    const path = lockPath();
    const lock1 = new Lock(path);
    await lock1.acquire();
    setTimeout(() => lock1.release(), 50);

    const lock2 = new Lock(path);
    await lock2.acquire({ timeout: 500 * MILLISECOND });
    lock2.release();
  });

  it('LockContextCancellation', async () => {
    const path = lockPath();
    const lock1 = held(new Lock(path));
    await lock1.acquire();

    const { signal, cancel } = withCancel();
    setTimeout(cancel, 50);
    await expect(new Lock(path).acquire({ timeout: 1 * SECOND }, signal)).rejects.toBeInstanceOf(ContextCanceledError);
  });

  it('LockTimeout returns ErrLockTimeout', async () => {
    const path = lockPath();
    const lock1 = held(new Lock(path));
    await lock1.acquire();
    await expect(new Lock(path).acquire({ timeout: 30 * MILLISECOND })).rejects.toBeInstanceOf(LockTimeoutError);
  });

  it('LockConcurrentAccess', async () => {
    const path = lockPath();
    let counter = 0;
    const workers = Array.from({ length: 10 }, async () => {
      const lock = new Lock(path);
      await lock.acquire({ timeout: 5 * SECOND });
      const value = counter;
      await delay(1);
      counter = value + 1;
      lock.release();
    });
    await Promise.all(workers);
    expect(counter).toBe(10);
  });

  it('LockCreatesDirectory', async () => {
    const path = join(tempDir(), 'subdir', 'nested', 'test.lock');
    const lock = held(new Lock(path));
    await lock.acquire();
    assertFileExists(path);
  });

  it('LockDoubleRelease', async () => {
    const lock = new Lock(lockPath());
    await lock.acquire();
    lock.release();
    expect(() => lock.release()).not.toThrow();
  });

  it('LockPath', () => {
    expect(new Lock('/some/path/test.lock').path).toBe('/some/path/test.lock');
  });

  it('TryAcquireSuccess', () => {
    const lock = new Lock(lockPath());
    expect(lock.tryAcquire()).toBe(true);
    lock.release();
  });

  it('LockSharedMode', async () => {
    const path = lockPath();
    const lock1 = held(new Lock(path));
    await lock1.acquire({ shared: true });
    const lock2 = held(new Lock(path));
    await lock2.acquire({ shared: true });

    expect(new Lock(path).tryAcquire()).toBe(false);

    lock1.release();
    lock2.release();
    const lock3 = held(new Lock(path));
    expect(lock3.tryAcquire()).toBe(true);
  });

  it('Shared lock waits for an exclusive holder', async () => {
    const path = lockPath();
    const exclusive = new Lock(path);
    expect(exclusive.tryAcquire()).toBe(true);
    setTimeout(() => exclusive.release(), 40);

    const shared = held(new Lock(path));
    await shared.acquire({ shared: true, timeout: 1 * SECOND });
    expect(shared.isHeld()).toBe(true);
  });

  it('Reclaims an exclusive lock left by a dead process', () => {
    const path = lockPath();
    writeFileSync(path, '');
    mkdirSync(`${path}.lck`);
    writeFileSync(join(`${path}.lck`, 'owner'), String(deadPid()));

    const lock = held(new Lock(path));
    expect(lock.tryAcquire()).toBe(true);
  });

  it('Respects an exclusive lock held by another live process', () => {
    const path = lockPath();
    writeFileSync(path, '');
    mkdirSync(`${path}.lck`);
    // The test runner's parent process is alive for the whole test.
    writeFileSync(join(`${path}.lck`, 'owner'), String(process.ppid));

    expect(new Lock(path).tryAcquire()).toBe(false);
  });

  it('Reclaims an ownerless mutex only after the grace period', () => {
    const path = lockPath();
    writeFileSync(path, '');
    mkdirSync(`${path}.lck`);
    expect(new Lock(path).tryAcquire()).toBe(false);

    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lck`, old, old);
    const lock = held(new Lock(path));
    expect(lock.tryAcquire()).toBe(true);
  });

  it('Ignores shared holders of dead processes', () => {
    const path = lockPath();
    writeFileSync(path, '');
    mkdirSync(`${path}.shared`);
    const stale = join(`${path}.shared`, `${deadPid()}.abcdef`);
    writeFileSync(stale, '');

    const lock = held(new Lock(path));
    expect(lock.tryAcquire()).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });
});
