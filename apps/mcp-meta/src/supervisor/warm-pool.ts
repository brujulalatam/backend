import type { Context } from '@/common/context';
import { formatGoDuration } from '@/common/go-json';
import type { Logger } from '@/common/logger';
import type { PodSpec } from '@/registry/manifest';
import type { PodInterface } from '@/supervisor/pod';
import type { PodPool } from '@/supervisor/pool';
import type { Supervisor } from '@/supervisor/supervisor';

/** Warm pool behaviour. Durations are in milliseconds. */
export interface WarmPoolConfig {
  /** How long a pool may sit idle before it is scaled down. */
  idleTimeout: number;
  /** How far ahead predictive scaling looks. */
  warmupLeadTime: number;
  /** Pods kept warm even when idle. */
  minWarmPods: number;
  /** Target average cold start latency. */
  coldStartTarget: number;
  enablePredictiveScaling: boolean;
  /** How long usage history is kept for prediction. */
  usageHistoryWindow: number;
}

export function defaultWarmPoolConfig(): WarmPoolConfig {
  return {
    idleTimeout: 5 * 60_000,
    warmupLeadTime: 30_000,
    minWarmPods: 0,
    coldStartTarget: 500,
    enablePredictiveScaling: true,
    usageHistoryWindow: 24 * 60 * 60_000,
  };
}

/**
 * Snapshot types keep the Go field names as JSON keys: the Go structs have no json tags, so encoding/json uses the
 * field names verbatim and /v1/admin/pools exposes them that way.
 */
export interface UsageStatsSnapshot {
  CallsLastMinute: number;
  CallsLastHour: number;
  CallsLast24Hours: number;
  /** RFC3339Nano; "0001-01-01T00:00:00Z" when the pool was never called (Go's zero time). */
  LastCall: string;
  TotalCalls: number;
  HourlyPattern: number[];
}

export interface ColdStartSnapshot {
  ColdStarts: number;
  WarmStarts: number;
  AvgColdStartMs: number;
  AvgWarmStartMs: number;
  MaxColdStartMs: number;
  P95ColdStartMs: number;
  MeetsTarget: boolean;
  TargetMs: number;
}

export interface WarmPoolStatus {
  Name: string;
  CurrentSize: number;
  HealthyCount: number;
  PendingCount: number;
  Usage: UsageStatsSnapshot | null;
  ColdStart: ColdStartSnapshot | null;
}

class UsageStats {
  callsLastMinute = 0;
  callsLastHour = 0;
  callsLast24Hours = 0;
  lastMinuteReset = Date.now();
  lastHourReset = Date.now();
  last24HoursReset = Date.now();
  readonly hourlyPattern: number[] = new Array<number>(24).fill(0);
  /** Epoch ms; 0 = never. */
  lastCall = 0;
  totalCalls = 0;
}

class ColdStartMetrics {
  coldStarts = 0;
  totalLatencyMs = 0;
  maxLatencyMs = 0;
  recentLatencies: number[] = [];
  warmStarts = 0;
  warmLatencyMs = 0;
}

const GO_ZERO_TIME = '0001-01-01T00:00:00Z';

/** Formats epoch milliseconds like Go's time.Time JSON (RFC3339Nano, trailing zeros trimmed). */
export function formatRFC3339Nano(ms: number): string {
  if (ms === 0) return GO_ZERO_TIME;
  return new Date(ms).toISOString().replace(/\.(\d*?)0*Z$/, (_m, frac: string) => (frac ? `.${frac}Z` : 'Z'));
}

/** Insertion sort, as in the Go helper (kept for parity with its test). */
export function sortInt64s(s: number[]): void {
  for (let i = 1; i < s.length; i++) {
    const v = s[i];
    let j = i - 1;
    while (j >= 0 && s[j] > v) {
      s[j + 1] = s[j];
      j--;
    }
    s[j + 1] = v;
  }
}

/** The management loop ticks (Go: 10 s, 1 min, 1 h); tests lower them. */
export const warmPoolTicks = { manage: 10_000, minute: 60_000, hour: 3_600_000 };

/**
 * Keeps pools warm based on usage: idle scale-down, predictive pre-warm by hourly pattern, cold start tracking
 * (Go: supervisor.WarmPoolManager). Not wired into the server by default, exactly like the Go main.
 */
export class WarmPoolManager {
  private readonly poolConfigs = new Map<string, PodSpec>();
  private readonly usageStats = new Map<string, UsageStats>();
  private readonly coldStarts = new Map<string, ColdStartMetrics>();
  private readonly logger: Logger;
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private resolveStopped?: () => void;
  private stopped: Promise<void> = Promise.resolve();
  private loopBusy = false;

  constructor(
    private readonly supervisor: Supervisor,
    private readonly config: WarmPoolConfig,
    logger: Logger,
  ) {
    this.logger = logger.with({ component: 'warm-pool-manager' });
  }

  start(ctx: Context): void {
    this.running = true;
    this.stopped = new Promise<void>((resolve) => (this.resolveStopped = resolve));
    const every = (ms: number, fn: () => void | Promise<void>) => {
      const t = setInterval(() => void fn(), ms);
      t.unref();
      this.timers.push(t);
    };
    every(warmPoolTicks.manage, async () => {
      if (this.loopBusy || !this.running) return;
      this.loopBusy = true;
      try {
        await this.checkIdlePools(ctx);
        if (this.config.enablePredictiveScaling) await this.checkPredictiveScaling(ctx);
      } finally {
        this.loopBusy = false;
      }
    });
    every(warmPoolTicks.minute, () => this.resetMinuteCounters());
    every(warmPoolTicks.hour, () => this.resetHourCounters());
    ctx.signal.addEventListener('abort', () => this.halt(), { once: true });
    this.logger.info('warm pool manager started', {
      idle_timeout: formatGoDuration(this.config.idleTimeout),
      warmup_lead_time: formatGoDuration(this.config.warmupLeadTime),
      predictive_scaling: this.config.enablePredictiveScaling,
    });
  }

  private halt(): void {
    if (!this.running) return;
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.resolveStopped?.();
  }

  async stop(): Promise<void> {
    this.halt();
    await this.stopped;
    this.logger.info('warm pool manager stopped');
  }

  registerPool(name: string, spec: PodSpec): void {
    this.poolConfigs.set(name, spec);
    this.usageStats.set(name, new UsageStats());
    this.coldStarts.set(name, new ColdStartMetrics());
    this.logger.info('pool registered for warm management', { pool: name });
  }

  unregisterPool(name: string): void {
    this.poolConfigs.delete(name);
    this.usageStats.delete(name);
    this.coldStarts.delete(name);
    this.logger.info('pool unregistered from warm management', { pool: name });
  }

  recordCall(poolName: string, latencyMs: number, wasColdStart: boolean): void {
    const stats = this.usageStats.get(poolName);
    if (!stats) return;
    const coldStats = this.coldStarts.get(poolName);
    const now = new Date();
    stats.totalCalls++;
    stats.callsLastMinute++;
    stats.callsLastHour++;
    stats.callsLast24Hours++;
    stats.lastCall = now.getTime();
    stats.hourlyPattern[now.getHours()]++;
    if (coldStats) {
      if (wasColdStart) {
        coldStats.coldStarts++;
        coldStats.totalLatencyMs += latencyMs;
        if (latencyMs > coldStats.maxLatencyMs) coldStats.maxLatencyMs = latencyMs;
        if (coldStats.recentLatencies.length >= 100) coldStats.recentLatencies = coldStats.recentLatencies.slice(1);
        coldStats.recentLatencies.push(latencyMs);
      } else {
        coldStats.warmStarts++;
        coldStats.warmLatencyMs += latencyMs;
      }
    }
  }

  getUsageStats(poolName: string): UsageStatsSnapshot | null {
    const stats = this.usageStats.get(poolName);
    if (!stats) return null;
    return {
      CallsLastMinute: stats.callsLastMinute,
      CallsLastHour: stats.callsLastHour,
      CallsLast24Hours: stats.callsLast24Hours,
      LastCall: formatRFC3339Nano(stats.lastCall),
      TotalCalls: stats.totalCalls,
      HourlyPattern: [...stats.hourlyPattern],
    };
  }

  getColdStartMetrics(poolName: string): ColdStartSnapshot | null {
    const metrics = this.coldStarts.get(poolName);
    if (!metrics) return null;
    const avgColdStart = metrics.coldStarts > 0 ? Math.trunc(metrics.totalLatencyMs / metrics.coldStarts) : 0;
    const avgWarmStart = metrics.warmStarts > 0 ? Math.trunc(metrics.warmLatencyMs / metrics.warmStarts) : 0;
    let p95 = 0;
    if (metrics.recentLatencies.length > 0) {
      const sorted = [...metrics.recentLatencies];
      sortInt64s(sorted);
      let idx = Math.trunc(sorted.length * 0.95);
      if (idx >= sorted.length) idx = sorted.length - 1;
      p95 = sorted[idx];
    }
    const targetMs = Math.trunc(this.config.coldStartTarget);
    return {
      ColdStarts: metrics.coldStarts,
      WarmStarts: metrics.warmStarts,
      AvgColdStartMs: avgColdStart,
      AvgWarmStartMs: avgWarmStart,
      MaxColdStartMs: metrics.maxLatencyMs,
      P95ColdStartMs: p95,
      MeetsTarget: avgColdStart <= targetMs,
      TargetMs: targetMs,
    };
  }

  /** Scales down pools idle for longer than idleTimeout (never below minReplicas unless it is 0). */
  async checkIdlePools(ctx: Context): Promise<void> {
    if (this.config.idleTimeout <= 0) return;
    const now = Date.now();
    for (const name of [...this.usageStats.keys()]) {
      const stats = this.usageStats.get(name);
      const spec = this.poolConfigs.get(name);
      if (!stats || !spec) continue;
      const lastCall = stats.lastCall;
      const idleDuration = now - lastCall;
      if (lastCall === 0 || idleDuration < this.config.idleTimeout) continue;
      const pool = this.supervisor.getPool(name);
      if (!pool) continue;
      const currentSize = pool.size();
      let targetSize = this.config.minWarmPods;
      if (spec.scaling && spec.scaling.minReplicas === 0) {
        targetSize = this.config.minWarmPods;
      } else if (spec.scaling) {
        if (targetSize < spec.scaling.minReplicas) targetSize = spec.scaling.minReplicas;
      }
      if (currentSize > targetSize) {
        const toRemove = currentSize - targetSize;
        this.logger.info('scaling down idle pool', {
          pool: name,
          current_size: currentSize,
          target_size: targetSize,
          idle_duration: formatGoDuration(idleDuration),
        });
        for (let i = 0; i < toRemove; i++) {
          try {
            await pool.scaleDown(ctx);
          } catch (err) {
            this.logger.warn('failed to scale down', { pool: name, error: (err as Error).message });
            break;
          }
        }
      }
    }
  }

  /** Pre-warms pools whose hourly pattern predicts demand warmupLeadTime from now. */
  async checkPredictiveScaling(ctx: Context): Promise<void> {
    const futureHour = new Date(Date.now() + this.config.warmupLeadTime).getHours();
    for (const name of [...this.usageStats.keys()]) {
      const stats = this.usageStats.get(name);
      const spec = this.poolConfigs.get(name);
      if (!stats || !spec) continue;
      const predictedCalls = this.predictDemand(stats, futureHour);
      if (predictedCalls === 0) continue;
      const pool = this.supervisor.getPool(name);
      if (!pool) {
        if (predictedCalls > 0) {
          this.logger.info('pre-warming pool for predicted demand', { pool: name, predicted_calls: predictedCalls });
          try {
            await this.supervisor.ensurePool(ctx, name, spec);
          } catch (err) {
            this.logger.warn('failed to pre-warm pool', { pool: name, error: (err as Error).message });
          }
        }
        continue;
      }
      // Rough heuristic: one pod per 10 calls per minute expected.
      let desiredSize = Math.trunc(predictedCalls / 10) + 1;
      if (spec.scaling) {
        if (desiredSize > spec.scaling.maxReplicas) desiredSize = spec.scaling.maxReplicas;
        if (desiredSize < spec.scaling.minReplicas) desiredSize = spec.scaling.minReplicas;
      }
      const currentSize = pool.size();
      if (desiredSize > currentSize) {
        this.logger.info('scaling up for predicted demand', {
          pool: name,
          current_size: currentSize,
          desired_size: desiredSize,
          predicted_calls: predictedCalls,
        });
        for (let i = 0; i < desiredSize - currentSize; i++) {
          try {
            await pool.scaleUp(ctx);
          } catch (err) {
            this.logger.warn('failed to scale up for prediction', { pool: name, error: (err as Error).message });
            break;
          }
        }
      }
    }
  }

  /** Average of the hour and its two neighbours in the hourly pattern (integer division, as in Go). */
  private predictDemand(stats: UsageStats, hour: number): number {
    const prevHour = (hour + 23) % 24;
    const nextHour = (hour + 1) % 24;
    return Math.trunc((stats.hourlyPattern[hour] + stats.hourlyPattern[prevHour] + stats.hourlyPattern[nextHour]) / 3);
  }

  resetMinuteCounters(): void {
    for (const stats of this.usageStats.values()) {
      stats.callsLastMinute = 0;
      stats.lastMinuteReset = Date.now();
    }
  }

  resetHourCounters(): void {
    for (const stats of this.usageStats.values()) {
      stats.callsLastHour = 0;
      stats.lastHourReset = Date.now();
    }
  }

  /** Warms a registered pool to desiredSize now. Unknown pools are ignored. */
  async preWarmPool(ctx: Context, poolName: string, desiredSize: number): Promise<void> {
    const spec = this.poolConfigs.get(poolName);
    if (!spec) return;
    const pool = await this.supervisor.ensurePool(ctx, poolName, spec);
    for (let i = pool.size(); i < desiredSize; i++) await pool.scaleUp(ctx);
    this.logger.info('pool pre-warmed', { pool: poolName, size: pool.size() });
  }

  status(): Record<string, WarmPoolStatus> {
    const result: Record<string, WarmPoolStatus> = {};
    // Go marshals the map with sorted keys.
    for (const name of [...this.poolConfigs.keys()].sort()) {
      const pool = this.supervisor.getPool(name);
      result[name] = {
        Name: name,
        CurrentSize: pool ? pool.size() : 0,
        HealthyCount: pool ? pool.healthyCount() : 0,
        PendingCount: pool ? pool.getPendingCount() : 0,
        Usage: this.usageStats.has(name) ? this.getUsageStats(name) : null,
        ColdStart: this.coldStarts.has(name) ? this.getColdStartMetrics(name) : null,
      };
    }
    return result;
  }
}

/** Wraps a pool so every acquire is recorded in the manager (latency > 100 ms counts as a cold start). */
export class WarmPoolAcquirer {
  constructor(
    private readonly pool: PodPool,
    private readonly manager: WarmPoolManager,
    private readonly name: string,
  ) {}

  acquire(): [PodInterface, () => void] {
    const start = performance.now();
    const [pod, release] = this.pool.acquireWithTracking();
    const latencyMs = Math.trunc(performance.now() - start);
    const wasColdStart = latencyMs > 100;
    return [
      pod,
      () => {
        this.manager.recordCall(this.name, latencyMs, wasColdStart);
        release();
      },
    ];
  }
}

/** Scale-to-zero settings. Durations in milliseconds. */
export interface ScaleToZeroConfig {
  enabled: boolean;
  idleTimeout: number;
  gracePeriod: number;
  cooldownPeriod: number;
}

interface IdleState {
  lastActivity: number;
  lastScaleDown: number;
  lastScaleUp: number;
  currentReplicas: number;
}

export interface IdleStats {
  LastActivity: string;
  /** Milliseconds. */
  IdleDuration: number;
  CurrentReplicas: number;
  LastScaleDown: string;
  LastScaleUp: string;
}

/** Tracks per-pool activity to decide scale-to-zero (Go: IdlePoolTracker). */
export class IdlePoolTracker {
  private readonly pools = new Map<string, IdleState>();

  constructor(
    private readonly config: ScaleToZeroConfig,
    readonly logger?: Logger,
  ) {}

  private state(poolName: string): IdleState {
    let s = this.pools.get(poolName);
    if (!s) {
      s = { lastActivity: 0, lastScaleDown: 0, lastScaleUp: 0, currentReplicas: 0 };
      this.pools.set(poolName, s);
    }
    return s;
  }

  recordActivity(poolName: string): void {
    this.state(poolName).lastActivity = Date.now();
  }

  shouldScaleToZero(poolName: string): boolean {
    if (!this.config.enabled) return false;
    const state = this.pools.get(poolName);
    if (!state) return false;
    const now = Date.now();
    const idleDuration = now - state.lastActivity;
    if (idleDuration < this.config.idleTimeout) return false;
    if (idleDuration < this.config.gracePeriod) return false;
    if (state.lastScaleDown !== 0 && now - state.lastScaleDown < this.config.cooldownPeriod) return false;
    return true;
  }

  recordScaleDown(poolName: string, replicas: number): void {
    const s = this.state(poolName);
    s.lastScaleDown = Date.now();
    s.currentReplicas = replicas;
  }

  recordScaleUp(poolName: string, replicas: number): void {
    const s = this.state(poolName);
    s.lastScaleUp = Date.now();
    s.currentReplicas = replicas;
  }

  getIdleStats(): Record<string, IdleStats> {
    const now = Date.now();
    const result: Record<string, IdleStats> = {};
    for (const [name, s] of this.pools) {
      result[name] = {
        LastActivity: formatRFC3339Nano(s.lastActivity),
        IdleDuration: now - s.lastActivity,
        CurrentReplicas: s.currentReplicas,
        LastScaleDown: formatRFC3339Nano(s.lastScaleDown),
        LastScaleUp: formatRFC3339Nano(s.lastScaleUp),
      };
    }
    return result;
  }
}

export interface MetricsSnapshot {
  ColdStartCount: number;
  WarmStartCount: number;
  AvgColdStartLatencyMs: number;
  AvgWarmStartLatencyMs: number;
  ScaleUpCount: number;
  ScaleDownCount: number;
  IdleTimeoutCount: number;
  PredictivePreWarmCount: number;
}

/** Simple counters for warm pool events (Go: WarmPoolMetrics). */
export class WarmPoolMetrics {
  private coldStartLatencyMs = 0;
  private coldStartCount = 0;
  private warmStartLatencyMs = 0;
  private warmStartCount = 0;
  private scaleUpCount = 0;
  private scaleDownCount = 0;
  private idleTimeoutCount = 0;
  private predictivePreWarmCount = 0;

  recordColdStart(latencyMs: number): void {
    this.coldStartLatencyMs += latencyMs;
    this.coldStartCount++;
  }

  recordWarmStart(latencyMs: number): void {
    this.warmStartLatencyMs += latencyMs;
    this.warmStartCount++;
  }

  recordScaleUp(): void {
    this.scaleUpCount++;
  }

  recordScaleDown(): void {
    this.scaleDownCount++;
  }

  recordIdleTimeout(): void {
    this.idleTimeoutCount++;
  }

  recordPredictivePreWarm(): void {
    this.predictivePreWarmCount++;
  }

  snapshot(): MetricsSnapshot {
    return {
      ColdStartCount: this.coldStartCount,
      WarmStartCount: this.warmStartCount,
      AvgColdStartLatencyMs: this.coldStartCount > 0 ? Math.trunc(this.coldStartLatencyMs / this.coldStartCount) : 0,
      AvgWarmStartLatencyMs: this.warmStartCount > 0 ? Math.trunc(this.warmStartLatencyMs / this.warmStartCount) : 0,
      ScaleUpCount: this.scaleUpCount,
      ScaleDownCount: this.scaleDownCount,
      IdleTimeoutCount: this.idleTimeoutCount,
      PredictivePreWarmCount: this.predictivePreWarmCount,
    };
  }
}
