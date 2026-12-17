import type Docker from 'dockerode';
import { MILLISECOND } from '@/common/duration';
import { wrapError } from '@/common/errors';
import { fixed1 } from '@/common/format';
import { isZeroTime, parseGoTime } from '@/common/go-time';
import type { DockerClient } from '@/runtime/docker-client';
import { ProcessManager, type ProcessClient } from '@/container/process';

/** Health verdict of a container. */
export const HealthStatus = {
  Healthy: 'healthy',
  Unhealthy: 'unhealthy',
  Starting: 'starting',
  Unknown: 'unknown',
} as const;
export type HealthStatus = (typeof HealthStatus)[keyof typeof HealthStatus];

/** The Docker operations health checks need. */
export type HealthClient = ProcessClient & Pick<DockerClient, 'containerInspect' | 'containerStats'>;

/** Limits that make a container unhealthy when exceeded. */
export interface HealthThresholds {
  maxMemoryPercent: number;
  maxCpuPercent: number;
  maxOrphanCount: number;
  maxZombieCount: number;
}

export const DefaultHealthThresholds: Readonly<HealthThresholds> = Object.freeze({
  maxMemoryPercent: 90.0,
  maxCpuPercent: 95.0,
  maxOrphanCount: 0,
  maxZombieCount: 0,
});

export interface HealthCheckOptions {
  thresholds?: HealthThresholds;
  checkProcesses?: boolean;
  checkNetwork?: boolean;
}

type HealthReportFields = Pick<
  HealthReport,
  | 'containerId'
  | 'status'
  | 'checkedAt'
  | 'startedAt'
  | 'processCount'
  | 'orphanCount'
  | 'orphanPids'
  | 'zombieCount'
  | 'zombiePids'
  | 'memoryUsage'
  | 'memoryLimit'
  | 'cpuPercent'
  | 'networkRxBytes'
  | 'networkTxBytes'
  | 'problems'
>;

/** Result of a health check. */
export class HealthReport {
  containerId = '';
  status: HealthStatus | '' = '';
  checkedAt?: Date;
  startedAt?: Date;

  processCount = 0;
  orphanCount = 0;
  orphanPids: number[] = [];
  zombieCount = 0;
  zombiePids: number[] = [];

  memoryUsage = 0;
  memoryLimit = 0;
  cpuPercent = 0;

  networkRxBytes = 0;
  networkTxBytes = 0;

  problems: string[] = [];

  constructor(init: Partial<HealthReportFields> = {}) {
    Object.assign(this, init);
  }

  memoryPercent(): number {
    if (this.memoryLimit === 0) {
      return 0;
    }
    return (this.memoryUsage / this.memoryLimit) * 100;
  }

  /** Time since the container started, in nanoseconds (0 when unknown). */
  uptime(): number {
    if (isZeroTime(this.startedAt)) {
      return 0;
    }
    return (Date.now() - (this.startedAt as Date).getTime()) * MILLISECOND;
  }

  addProblem(problem: string): void {
    this.problems.push(problem);
  }

  /** Sets the status from the thresholds, recording a problem for each one exceeded. */
  evaluate(thresholds: HealthThresholds): void {
    this.status = HealthStatus.Healthy;

    const memPercent = this.memoryPercent();
    if (this.memoryLimit > 0 && memPercent > thresholds.maxMemoryPercent) {
      this.problems.push(
        `memory usage ${fixed1(memPercent)}% exceeds threshold ${fixed1(thresholds.maxMemoryPercent)}%`,
      );
      this.status = HealthStatus.Unhealthy;
    }

    if (this.cpuPercent > thresholds.maxCpuPercent) {
      this.problems.push(
        `CPU usage ${fixed1(this.cpuPercent)}% exceeds threshold ${fixed1(thresholds.maxCpuPercent)}%`,
      );
      this.status = HealthStatus.Unhealthy;
    }

    if (this.orphanCount > thresholds.maxOrphanCount) {
      this.problems.push(`${this.orphanCount} orphan processes detected (max ${thresholds.maxOrphanCount} allowed)`);
      this.status = HealthStatus.Unhealthy;
    }

    if (this.zombieCount > thresholds.maxZombieCount) {
      this.problems.push(`${this.zombieCount} zombie processes detected (max ${thresholds.maxZombieCount} allowed)`);
      this.status = HealthStatus.Unhealthy;
    }
  }

  summary(): string {
    if (this.problems.length === 0) {
      return `${this.status}: ${this.processCount} processes, ${fixed1(this.memoryPercent())}% memory, ${fixed1(this.cpuPercent)}% CPU`;
    }
    const problemText = this.problems.length > 1 ? 'problems' : 'problem';
    return `${this.status}: ${this.problems.length} ${problemText} found`;
  }
}

/** CPU usage percentage from one stats sample (Docker CLI formula). */
export function calculateCpuPercent(stats: Docker.ContainerStats): number {
  const cpuDelta = (stats.cpu_stats?.cpu_usage?.total_usage ?? 0) - (stats.precpu_stats?.cpu_usage?.total_usage ?? 0);
  const systemDelta = (stats.cpu_stats?.system_cpu_usage ?? 0) - (stats.precpu_stats?.system_cpu_usage ?? 0);

  if (systemDelta > 0 && cpuDelta > 0) {
    let cpuCount = stats.cpu_stats?.cpu_usage?.percpu_usage?.length ?? 0;
    if (cpuCount === 0) {
      cpuCount = 1;
    }
    return (cpuDelta / systemDelta) * cpuCount * 100.0;
  }
  return 0;
}

/** Checks container resource usage and process hygiene. */
export class HealthChecker {
  private readonly processManager: ProcessManager;

  constructor(private readonly client: HealthClient | null | undefined) {
    this.processManager = new ProcessManager(client);
  }

  async check(containerId: string, optsInput?: HealthCheckOptions | null, signal?: AbortSignal): Promise<HealthReport> {
    const opts: HealthCheckOptions = optsInput ?? {
      thresholds: { ...DefaultHealthThresholds },
      checkProcesses: true,
      checkNetwork: false,
    };
    const thresholds = opts.thresholds ?? { ...DefaultHealthThresholds };

    if (!this.client) {
      throw new Error('no Docker client available');
    }

    const report = new HealthReport({ containerId, status: HealthStatus.Unknown, checkedAt: new Date() });

    let info;
    try {
      info = await this.client.containerInspect(containerId, signal);
    } catch (err) {
      throw wrapError('failed to inspect container', err);
    }

    if (info.State?.StartedAt) {
      const startedAt = parseGoTime(info.State.StartedAt);
      if (!isZeroTime(startedAt)) {
        report.startedAt = startedAt;
      }
    }

    let stats: Docker.ContainerStats;
    try {
      stats = await this.client.containerStats(containerId, signal);
    } catch (err) {
      throw wrapError('failed to get container stats', err);
    }

    if (!stats || typeof stats !== 'object') {
      report.problems.push('failed to parse stats: unexpected stats response');
    } else {
      report.memoryUsage = stats.memory_stats?.usage ?? 0;
      report.memoryLimit = stats.memory_stats?.limit ?? 0;
      report.cpuPercent = calculateCpuPercent(stats);

      if (opts.checkNetwork) {
        for (const net of Object.values(stats.networks ?? {})) {
          report.networkRxBytes += net.rx_bytes ?? 0;
          report.networkTxBytes += net.tx_bytes ?? 0;
        }
      }
    }

    if (opts.checkProcesses) {
      try {
        const snapshot = await this.processManager.takeSnapshot(containerId, signal);
        report.processCount = snapshot.processes.length;

        const orphans = snapshot.orphans();
        report.orphanCount = orphans.length;
        for (const p of orphans) {
          if (p.pid !== 1) {
            report.orphanPids.push(p.pid);
          }
        }

        const zombies = snapshot.zombies();
        report.zombieCount = zombies.length;
        for (const p of zombies) {
          report.zombiePids.push(p.pid);
        }
      } catch {
        // Process information is optional, like in the Go checker.
      }
    }

    report.evaluate(thresholds);
    return report;
  }

  quickCheck(containerId: string, signal?: AbortSignal): Promise<HealthReport> {
    return this.check(
      containerId,
      { thresholds: { ...DefaultHealthThresholds }, checkProcesses: false, checkNetwork: false },
      signal,
    );
  }
}
