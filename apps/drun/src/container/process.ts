import { wrapError } from '@/common/errors';
import { scanInt } from '@/common/format';
import type { DockerClient } from '@/runtime/docker-client';
import { ExecHandler, type ExecClient } from '@/container/exec';

/** The Docker operations process management needs. */
export type ProcessClient = ExecClient & Pick<DockerClient, 'containerTop'>;

type ProcessInfoFields = Pick<ProcessInfo, 'pid' | 'ppid' | 'command' | 'args' | 'state' | 'user' | 'cpu' | 'memory'>;

/** One process inside a container. */
export class ProcessInfo {
  pid = 0;
  ppid = 0;
  command = '';
  args: string[] = [];
  state = '';
  user = '';
  cpu = 0;
  memory = 0;

  constructor(init: Partial<ProcessInfoFields> = {}) {
    Object.assign(this, init);
  }

  toString(): string {
    return `${this.pid}: ${this.command} ${this.args.join(' ')}`;
  }

  isZombie(): boolean {
    return this.state.toLowerCase() === 'zombie';
  }

  /** Re-parented to PID 1. */
  isOrphan(): boolean {
    return this.ppid === 1;
  }
}

/** Processes added and removed between two snapshots. */
export interface ProcessDiff {
  added: ProcessInfo[];
  removed: ProcessInfo[];
}

/** The process list of a container at one point in time. */
export class ProcessSnapshot {
  processes: ProcessInfo[] = [];
  timestamp = new Date();

  add(process: ProcessInfo): void {
    this.processes.push(process);
  }

  getByPid(pid: number): ProcessInfo | undefined {
    return this.processes.find((p) => p.pid === pid);
  }

  pids(): number[] {
    return this.processes.map((p) => p.pid);
  }

  /** Processes in this snapshot that are not in `old` (added) and the reverse (removed). */
  diff(old: ProcessSnapshot): ProcessDiff {
    const oldPids = new Set(old.processes.map((p) => p.pid));
    const newPids = new Set(this.processes.map((p) => p.pid));
    return {
      added: this.processes.filter((p) => !oldPids.has(p.pid)),
      removed: old.processes.filter((p) => !newPids.has(p.pid)),
    };
  }

  zombies(): ProcessInfo[] {
    return this.processes.filter((p) => p.isZombie());
  }

  orphans(): ProcessInfo[] {
    return this.processes.filter((p) => p.isOrphan());
  }
}

/** Go `NewProcessSnapshot()`. */
export function newProcessSnapshot(): ProcessSnapshot {
  return new ProcessSnapshot();
}

/** Lists and signals processes inside containers. */
export class ProcessManager {
  constructor(private readonly client: ProcessClient | null | undefined) {}

  /** `docker top <id> -eo pid,ppid,state,user,cmd`. */
  async takeSnapshot(containerId: string, signal?: AbortSignal): Promise<ProcessSnapshot> {
    if (!this.client) {
      throw new Error('no Docker client available');
    }

    let top;
    try {
      top = await this.client.containerTop(containerId, ['-eo', 'pid,ppid,state,user,cmd'], signal);
    } catch (err) {
      throw wrapError('failed to get container processes', err);
    }

    const snapshot = new ProcessSnapshot();
    for (const proc of top.Processes) {
      if (proc.length < 5) {
        continue;
      }
      snapshot.add(
        new ProcessInfo({
          pid: scanInt(proc[0] as string),
          ppid: scanInt(proc[1] as string),
          state: proc[2] as string,
          user: proc[3] as string,
          command: proc[4] as string,
        }),
      );
    }
    return snapshot;
  }

  /** Runs `kill -<sig> <pid>` inside the container. */
  async killProcess(containerId: string, pid: number, sig: string, signal?: AbortSignal): Promise<void> {
    if (!this.client) {
      throw new Error('no Docker client available');
    }

    let result;
    try {
      result = await new ExecHandler(this.client).exec(
        containerId,
        ['/bin/sh', '-c', `kill -${sig} ${pid}`],
        {},
        signal,
      );
    } catch (err) {
      throw wrapError(`failed to kill process ${pid}`, err);
    }
    if (result.exitCode !== 0) {
      throw new Error(`kill command failed: ${result.stderr.toString()}`);
    }
  }

  /** Signals every orphan except PID 1; returns how many were signalled. */
  async killOrphans(containerId: string, sig: string, signal?: AbortSignal): Promise<number> {
    const snapshot = await this.takeSnapshot(containerId, signal);
    let killed = 0;
    for (const p of snapshot.orphans()) {
      if (p.pid === 1) {
        continue;
      }
      try {
        await this.killProcess(containerId, p.pid, sig, signal);
      } catch {
        continue;
      }
      killed++;
    }
    return killed;
  }

  /** Counts zombie processes (they are reaped by the init process). */
  async cleanupZombies(containerId: string, signal?: AbortSignal): Promise<number> {
    const snapshot = await this.takeSnapshot(containerId, signal);
    return snapshot.zombies().length;
  }
}
