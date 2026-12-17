import { formatDuration, SECOND } from '@/common/duration';
import type { DockerClient } from '@/runtime/docker-client';

export const RecommendationType = {
  Memory: 'memory',
  CPU: 'cpu',
  General: 'general',
} as const;
export type RecommendationType = (typeof RecommendationType)[keyof typeof RecommendationType];

export const Priority = {
  Low: 'low',
  Medium: 'medium',
  High: 'high',
} as const;
export type Priority = (typeof Priority)[keyof typeof Priority];

/** One resource usage sample. */
export class StatsSample {
  timestamp = new Date(0);
  cpuPercent = 0;
  memoryBytes = 0;
  memoryLimit = 0;
  networkRx = 0;
  networkTx = 0;
  blockRead = 0;
  blockWrite = 0;
  pids = 0;

  constructor(init: Partial<Omit<StatsSample, 'memoryPercent'>> = {}) {
    Object.assign(this, init);
  }

  memoryPercent(): number {
    if (this.memoryLimit === 0) {
      return 0;
    }
    return (this.memoryBytes / this.memoryLimit) * 100;
  }
}

/** A bounded ring of samples. */
export class StatsHistory {
  samples: StatsSample[] = [];

  constructor(public maxSamples: number) {}

  add(sample: StatsSample): void {
    this.samples.push(sample);
    if (this.samples.length > this.maxSamples) {
      this.samples = this.samples.slice(1);
    }
  }

  average(): StatsSample {
    if (this.samples.length === 0) {
      return new StatsSample();
    }
    let totalCpu = 0;
    let totalMem = 0;
    for (const sample of this.samples) {
      totalCpu += sample.cpuPercent;
      totalMem += sample.memoryBytes;
    }
    return new StatsSample({
      cpuPercent: totalCpu / this.samples.length,
      // Go integer division.
      memoryBytes: Math.trunc(totalMem / this.samples.length),
    });
  }

  max(): StatsSample {
    if (this.samples.length === 0) {
      return new StatsSample();
    }
    const max = new StatsSample();
    for (const sample of this.samples) {
      if (sample.cpuPercent > max.cpuPercent) {
        max.cpuPercent = sample.cpuPercent;
      }
      if (sample.memoryBytes > max.memoryBytes) {
        max.memoryBytes = sample.memoryBytes;
      }
    }
    return max;
  }

  min(): StatsSample {
    const first = this.samples[0];
    if (!first) {
      return new StatsSample();
    }
    const min = new StatsSample({ cpuPercent: first.cpuPercent, memoryBytes: first.memoryBytes });
    for (const sample of this.samples) {
      if (sample.cpuPercent < min.cpuPercent) {
        min.cpuPercent = sample.cpuPercent;
      }
      if (sample.memoryBytes < min.memoryBytes) {
        min.memoryBytes = sample.memoryBytes;
      }
    }
    return min;
  }
}

/** Aggregated usage of one container. `duration` is in nanoseconds. */
export class StatsReport {
  containerId = '';
  duration = 0;
  sampleCount = 0;
  avgCpuPercent = 0;
  maxCpuPercent = 0;
  minCpuPercent = 0;
  avgMemory = 0;
  maxMemory = 0;
  minMemory = 0;
  avgMemoryPercent = 0;
  maxMemoryPercent = 0;

  constructor(init: Partial<Omit<StatsReport, 'summary'>> = {}) {
    Object.assign(this, init);
  }

  summary(): string {
    return (
      `Container: ${this.containerId}\n` +
      `Duration: ${formatDuration(this.duration)}\n` +
      `Samples: ${this.sampleCount}\n` +
      `CPU: avg=${this.avgCpuPercent.toFixed(1)}%, max=${this.maxCpuPercent.toFixed(1)}%\n` +
      `Memory: avg=${formatBytes(this.avgMemory)}, max=${formatBytes(this.maxMemory)}\n`
    );
  }
}

/** Sampling options. `interval` is in nanoseconds. */
export class TrackerOptions {
  interval = 1 * SECOND;
  maxSamples = 3600;

  withInterval(d: number): this {
    this.interval = d;
    return this;
  }

  withMaxSamples(n: number): this {
    this.maxSamples = n;
    return this;
  }
}

export interface Recommendation {
  type: RecommendationType;
  description: string;
  priority: Priority;
}

export function generateRecommendations(report: StatsReport): Recommendation[] {
  const recs: Recommendation[] = [];
  if (report.avgMemoryPercent > 90 || report.maxMemoryPercent > 95) {
    recs.push({
      type: RecommendationType.Memory,
      description: 'Memory usage is consistently high. Consider increasing memory limit.',
      priority: Priority.High,
    });
  }
  if (report.avgCpuPercent > 90 || report.maxCpuPercent > 95) {
    recs.push({
      type: RecommendationType.CPU,
      description: 'CPU usage is consistently high. Consider allocating more CPU resources.',
      priority: Priority.High,
    });
  }
  return recs;
}

export class StatsDisplay {
  formatSample(sample: StatsSample): string {
    return (
      `CPU: ${sample.cpuPercent.toFixed(1)}%, Memory: ${formatBytes(sample.memoryBytes)} ` +
      `(${sample.memoryPercent().toFixed(1)}%)`
    );
  }

  formatReport(report: StatsReport): string {
    return report.summary();
  }
}

/** Human-readable size with 1024-based units (`512 B`, `1.0 KB`, `1.5 MB`). */
export function formatBytes(bytes: number): string {
  const KB = 1024;
  const MB = KB * 1024;
  const GB = MB * 1024;
  if (bytes >= GB) {
    return `${(bytes / GB).toFixed(1)} GB`;
  }
  if (bytes >= MB) {
    return `${(bytes / MB).toFixed(1)} MB`;
  }
  if (bytes >= KB) {
    return `${(bytes / KB).toFixed(1)} KB`;
  }
  return `${Math.trunc(bytes)} B`;
}

/** Keeps per-container sample histories. Like the Go code, `start` only prepares the history. */
export class Tracker {
  private readonly history = new Map<string, StatsHistory>();

  constructor(readonly client: DockerClient | null = null) {}

  start(containerId: string, opts?: TrackerOptions | null, _signal?: AbortSignal): Promise<void> {
    if (!this.client) {
      return Promise.reject(new Error('no Docker client available'));
    }
    const options = opts ?? new TrackerOptions();
    this.history.set(containerId, new StatsHistory(options.maxSamples));
    return Promise.resolve();
  }

  getHistory(containerId: string): StatsHistory | undefined {
    return this.history.get(containerId);
  }

  generateReport(containerId: string): StatsReport {
    const history = this.getHistory(containerId);
    if (!history) {
      return new StatsReport();
    }
    const avg = history.average();
    const max = history.max();
    const min = history.min();
    return new StatsReport({
      containerId,
      sampleCount: history.samples.length,
      avgCpuPercent: avg.cpuPercent,
      maxCpuPercent: max.cpuPercent,
      minCpuPercent: min.cpuPercent,
      avgMemory: avg.memoryBytes,
      maxMemory: max.memoryBytes,
      minMemory: min.memoryBytes,
    });
  }
}
