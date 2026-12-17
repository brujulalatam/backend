import { randomBytes } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { sleep } from '@/common/context';
import { signalError } from '@/common/errors';
import { toMilliseconds } from '@/common/duration';

/** `lock.ErrLockBusy`. */
export class LockBusyError extends Error {
  constructor() {
    super('lock is held by another process');
    this.name = 'LockBusyError';
  }
}

/** `lock.ErrLockTimeout`. */
export class LockTimeoutError extends Error {
  constructor() {
    super('timeout waiting for lock');
    this.name = 'LockTimeoutError';
  }
}

/** `timeout` is in nanoseconds; 0 waits until the lock is free or the signal aborts. */
export interface LockOptions {
  timeout?: number;
  shared?: boolean;
}

const POLL_INTERVAL_MS = 10;
/** A mutex directory without an owner file older than this is considered abandoned. */
const ORPHAN_GRACE_MS = 5000;

type Held = { kind: 'exclusive' } | { kind: 'shared'; holderFile: string };

/**
 * A cross-process file lock. The Go version used `flock(2)`; this port avoids native code:
 * - `${path}` is created (as Go did) so callers can rely on it existing,
 * - `${path}.lck/` is created with `mkdir` (atomic) and acts as the exclusive mutex, with an
 *   `owner` file holding the PID,
 * - `${path}.shared/` holds one file per shared holder, named after its PID.
 * Holders whose process has died are cleaned up automatically. Locks are per `Lock` instance:
 * two instances in the same process exclude each other, like two flock'ed descriptors.
 */
export class Lock {
  private held: Held | null = null;

  constructor(readonly path: string) {}

  private get mutexDir(): string {
    return `${this.path}.lck`;
  }

  private get sharedDir(): string {
    return `${this.path}.shared`;
  }

  /** Acquires the lock, polling every 10 ms; throws `LockTimeoutError` or the context error. */
  async acquire(opts?: LockOptions | null, signal?: AbortSignal): Promise<void> {
    const options = opts ?? {};
    this.prepare();

    const shared = options.shared ?? false;
    const timeout = options.timeout ?? 0;
    const deadline = timeout === 0 ? Infinity : Date.now() + toMilliseconds(timeout);

    for (;;) {
      if (signal?.aborted) {
        throw signalError(signal);
      }
      // Like the Go ticker, the first attempt happens after one poll interval.
      await sleep(POLL_INTERVAL_MS, signal);
      if (Date.now() > deadline) {
        throw new LockTimeoutError();
      }
      if (shared ? this.tryShared() : this.tryExclusive()) {
        return;
      }
    }
  }

  /** Takes the exclusive lock without waiting; false when another holder has it. */
  tryAcquire(): boolean {
    this.prepare();
    return this.tryExclusive();
  }

  /** Releases the lock; a no-op when it is not held. */
  release(): void {
    const held = this.held;
    if (!held) {
      return;
    }
    this.held = null;
    if (held.kind === 'exclusive') {
      rmSync(this.mutexDir, { recursive: true, force: true });
    } else {
      rmSync(held.holderFile, { force: true });
    }
  }

  /** Reports whether this instance currently holds the lock. */
  isHeld(): boolean {
    return this.held !== null;
  }

  private prepare(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o755 });
    closeSync(openSync(this.path, 'a', 0o644));
  }

  private tryExclusive(): boolean {
    if (this.held) {
      return this.held.kind === 'exclusive';
    }
    if (!this.lockMutex()) {
      return false;
    }
    if (this.liveSharedHolders().length > 0) {
      this.unlockMutex();
      return false;
    }
    this.held = { kind: 'exclusive' };
    return true;
  }

  private tryShared(): boolean {
    if (this.held) {
      return true;
    }
    if (!this.lockMutex()) {
      return false;
    }
    try {
      mkdirSync(this.sharedDir, { recursive: true, mode: 0o755 });
      const holderFile = join(this.sharedDir, `${process.pid}.${randomBytes(6).toString('hex')}`);
      writeFileSync(holderFile, String(process.pid), { mode: 0o644 });
      this.held = { kind: 'shared', holderFile };
      return true;
    } finally {
      this.unlockMutex();
    }
  }

  /** mkdir-based mutex; reclaims it when its owner process is gone. */
  private lockMutex(): boolean {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        mkdirSync(this.mutexDir, { mode: 0o755 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err;
        }
        if (this.mutexIsStale()) {
          rmSync(this.mutexDir, { recursive: true, force: true });
          continue;
        }
        return false;
      }
      writeFileSync(join(this.mutexDir, 'owner'), String(process.pid), { mode: 0o644 });
      return true;
    }
    return false;
  }

  private unlockMutex(): void {
    rmSync(this.mutexDir, { recursive: true, force: true });
  }

  private mutexIsStale(): boolean {
    let owner: string;
    try {
      owner = readFileSync(join(this.mutexDir, 'owner'), 'utf8');
    } catch {
      // The owner file is written right after mkdir; only a long-missing one means a crash.
      try {
        return Date.now() - statSync(this.mutexDir).mtimeMs > ORPHAN_GRACE_MS;
      } catch {
        return false;
      }
    }
    const pid = Number(owner.trim());
    return Number.isInteger(pid) && pid > 0 && !processAlive(pid);
  }

  /** Shared holder files of live processes; files of dead processes are removed. */
  private liveSharedHolders(): string[] {
    let entries: string[];
    try {
      entries = readdirSync(this.sharedDir);
    } catch {
      return [];
    }
    const live: string[] = [];
    for (const entry of entries) {
      const pid = Number(entry.split('.')[0]);
      if (Number.isInteger(pid) && pid > 0 && !processAlive(pid)) {
        try {
          unlinkSync(join(this.sharedDir, entry));
        } catch {
          // Already removed by another process.
        }
        continue;
      }
      live.push(entry);
    }
    return live;
  }
}

/** `process.kill(pid, 0)`: EPERM still means the process exists. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
