import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '@/common/logger';
import type { PodSpec } from '@/registry/manifest';
import type { PodInterface } from '@/supervisor/pod';
import { defaultPodFactory, type PodFactory } from '@/supervisor/pool';
import type { RuntimeRegistry } from '@/supervisor/runtime-adapter';

/** Directory of the JS pod fixtures. */
export const FIXTURES_DIR = join(import.meta.dirname, '..', 'fixtures');

/** Port of the Go test/testpod (ping, echo, slow, crash, call_external, ...). */
export const TESTPOD = join(FIXTURES_DIR, 'testpod.mjs');

/** Answers "env" with the environment the pod inherited. */
export const ENVPOD = join(FIXTURES_DIR, 'envpod.mjs');

/** The command the Go tests spelled as `go run ../../test/testpod/main.go`. */
export const TESTPOD_COMMAND = ['node', TESTPOD];

/** A PodSpec with Go's zero values for everything the caller leaves out (durations in ms). */
export function podSpec(overrides: Partial<PodSpec> = {}): PodSpec {
  return {
    name: 'test-pod',
    runtime: '',
    command: [...TESTPOD_COMMAND],
    workdir: '',
    env: {},
    startupTimeout: 0,
    callTimeout: 0,
    shutdownTimeout: 0,
    preWarm: false,
    tools: [],
    ...overrides,
  };
}

/** True while a process with this PID exists. */
export function isAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Polls until cond() is true or the timeout passes; returns the last value of cond(). */
export async function waitFor(cond: () => boolean, timeoutMs = 3000, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(stepMs);
  }
  return cond();
}

/**
 * Records the PID of every pod process a test starts so the suite can check that all of them exited. Leftovers are
 * killed (they are processes this suite started) and reported.
 */
export class ProcessTracker {
  private readonly pids = new Set<number>();

  track(pid: number): void {
    if (pid > 0) this.pids.add(pid);
  }

  /** A pod factory that spawns real pods and records their PIDs. */
  factory(): PodFactory {
    return async (name: string, spec: PodSpec, logger: Logger, runtime: RuntimeRegistry): Promise<PodInterface> => {
      const pod = await defaultPodFactory(name, spec, logger, runtime);
      this.track(pod.status().pid);
      return pod;
    };
  }

  alive(): number[] {
    return [...this.pids].filter((pid) => isAlive(pid));
  }

  /** Waits for every tracked process to exit; kills and returns the ones still running after timeoutMs. */
  async reap(timeoutMs = 10_000): Promise<number[]> {
    await waitFor(() => this.alive().length === 0, timeoutMs, 50);
    const leftovers = this.alive();
    for (const pid of leftovers) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    this.pids.clear();
    return leftovers;
  }
}
