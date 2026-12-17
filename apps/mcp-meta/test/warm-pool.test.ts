import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { Context } from '@/common/context';
import { discardLogger } from '@/common/logger';
import { parseManifest, type PodSpec, type ScalingSpec } from '@/registry/manifest';
import type { PodPool } from '@/supervisor/pool';
import { Supervisor } from '@/supervisor/supervisor';
import {
  defaultWarmPoolConfig,
  formatRFC3339Nano,
  IdlePoolTracker,
  sortInt64s,
  WarmPoolManager,
  WarmPoolMetrics,
  type WarmPoolConfig,
} from '@/supervisor/warm-pool';

const logger = discardLogger();

function spec(name = 'test-pod', scaling?: ScalingSpec): PodSpec {
  return {
    name,
    runtime: '',
    command: ['echo', 'hello'],
    workdir: '',
    env: {},
    startupTimeout: 0,
    callTimeout: 0,
    shutdownTimeout: 0,
    preWarm: false,
    tools: [],
    ...(scaling ? { scaling } : {}),
  };
}

function manager(config: Partial<WarmPoolConfig> = {}, supervisor: Supervisor = new Supervisor(logger)): WarmPoolManager {
  return new WarmPoolManager(supervisor, { ...defaultWarmPoolConfig(), ...config }, logger);
}

/** A pool stand-in that counts scale operations. */
function fakePool(size: number) {
  const pool = {
    current: size,
    scaledUp: 0,
    scaledDown: 0,
    size: () => pool.current,
    healthyCount: () => pool.current,
    getPendingCount: () => 2,
    scaleUp: async () => {
      pool.current++;
      pool.scaledUp++;
    },
    scaleDown: async () => {
      pool.current--;
      pool.scaledDown++;
    },
  };
  return pool;
}

function fakeSupervisor(pools: Record<string, ReturnType<typeof fakePool>>, ensured: string[] = []): Supervisor {
  return {
    getPool: (name: string) => pools[name] as unknown as PodPool | undefined,
    ensurePool: async (_ctx: Context, name: string) => {
      ensured.push(name);
      pools[name] ??= fakePool(1);
      return pools[name] as unknown as PodPool;
    },
  } as unknown as Supervisor;
}

describe('WarmPoolManager (Go: supervisor/warm_pool_test.go)', () => {
  it('has the Go defaults', () => {
    expect(defaultWarmPoolConfig()).toEqual({
      idleTimeout: 300_000,
      warmupLeadTime: 30_000,
      minWarmPods: 0,
      coldStartTarget: 500,
      enablePredictiveScaling: true,
      usageHistoryWindow: 86_400_000,
    });
  });

  it('registers and unregisters pools', () => {
    const m = manager();
    m.registerPool('test-pod', spec());
    expect(m.status()['test-pod']).toBeDefined();
    m.unregisterPool('test-pod');
    expect(m.status()['test-pod']).toBeUndefined();
  });

  it('records calls and cold start metrics', () => {
    const m = manager();
    m.registerPool('test-pod', spec());
    for (let i = 0; i < 10; i++) m.recordCall('test-pod', 50, false);
    for (let i = 0; i < 5; i++) m.recordCall('test-pod', 200, true);
    const usage = m.getUsageStats('test-pod')!;
    expect(usage.TotalCalls).toBe(15);
    expect(usage.CallsLastMinute).toBe(15);
    const cold = m.getColdStartMetrics('test-pod')!;
    expect(cold).toMatchObject({ ColdStarts: 5, WarmStarts: 10, AvgColdStartMs: 200, AvgWarmStartMs: 50, MaxColdStartMs: 200 });
  });

  it('buckets calls by the current hour', () => {
    const m = manager();
    m.registerPool('test-pod', spec());
    for (let i = 0; i < 100; i++) m.recordCall('test-pod', 50, false);
    expect(m.getUsageStats('test-pod')!.HourlyPattern[new Date().getHours()]).toBe(100);
  });

  it('checks the cold start target', () => {
    const m = manager({ coldStartTarget: 500 });
    m.registerPool('test-pod', spec());
    for (let i = 0; i < 10; i++) m.recordCall('test-pod', 400, true);
    expect(m.getColdStartMetrics('test-pod')!.MeetsTarget).toBe(true);
    for (let i = 0; i < 20; i++) m.recordCall('test-pod', 600, true);
    const metrics = m.getColdStartMetrics('test-pod')!;
    expect(metrics.AvgColdStartMs).toBe(533);
    expect(metrics.MeetsTarget).toBe(false);
  });

  it('starts and stops cleanly', async () => {
    const m = manager();
    const [ctx, cancel] = Context.background().withCancel();
    m.start(ctx);
    await sleep(50);
    await m.stop();
    cancel();
  });

  it('computes the cold start p95', () => {
    const m = manager();
    m.registerPool('test-pod', spec());
    for (let i = 0; i < 95; i++) m.recordCall('test-pod', 100, true);
    for (let i = 0; i < 5; i++) m.recordCall('test-pod', 1000, true);
    const p95 = m.getColdStartMetrics('test-pod')!.P95ColdStartMs;
    expect(p95).toBeGreaterThanOrEqual(900);
    expect(p95).toBeLessThanOrEqual(1100);
  });

  it('ignores unknown pools', () => {
    const m = manager();
    m.recordCall('nonexistent', 100, true);
    expect(m.getUsageStats('nonexistent')).toBeNull();
    expect(m.getColdStartMetrics('nonexistent')).toBeNull();
  });

  it('serializes status with Go field names and sorted pool names', () => {
    const pools = { 'b-pod': fakePool(2) };
    const m = manager({}, fakeSupervisor(pools));
    m.registerPool('b-pod', spec('b-pod'));
    m.registerPool('a-pod', spec('a-pod'));
    const status = m.status();
    expect(Object.keys(status)).toEqual(['a-pod', 'b-pod']);
    expect(status['a-pod']).toMatchObject({ Name: 'a-pod', CurrentSize: 0, HealthyCount: 0, PendingCount: 0 });
    expect(status['b-pod']).toMatchObject({ Name: 'b-pod', CurrentSize: 2, HealthyCount: 2, PendingCount: 2 });
    expect(Object.keys(status['b-pod'])).toEqual(['Name', 'CurrentSize', 'HealthyCount', 'PendingCount', 'Usage', 'ColdStart']);
    expect(status['b-pod'].Usage!.LastCall).toBe('0001-01-01T00:00:00Z');
    expect(status['b-pod'].Usage!.HourlyPattern).toHaveLength(24);
  });

  it('scales idle pools down to the warm floor', async () => {
    const pools = { idle: fakePool(3), floor: fakePool(3), fresh: fakePool(3) };
    const m = manager({ idleTimeout: 10, minWarmPods: 1 }, fakeSupervisor(pools));
    m.registerPool('idle', spec('idle'));
    m.registerPool('floor', spec('floor', { minReplicas: 2, maxReplicas: 5, targetPending: 0, scaleDownDelay: 0 }));
    m.registerPool('fresh', spec('fresh'));
    m.recordCall('idle', 1, false);
    m.recordCall('floor', 1, false);
    await sleep(30);
    m.recordCall('fresh', 1, false);
    await m.checkIdlePools(Context.background());
    expect(pools.idle.current).toBe(1);
    expect(pools.floor.current).toBe(2);
    expect(pools.fresh.current).toBe(3);
  });

  it('never scales pools that were never called', async () => {
    const pools = { quiet: fakePool(3) };
    const m = manager({ idleTimeout: 1 }, fakeSupervisor(pools));
    m.registerPool('quiet', spec('quiet'));
    await sleep(5);
    await m.checkIdlePools(Context.background());
    expect(pools.quiet.scaledDown).toBe(0);
  });

  it('pre-warms and scales up for predicted demand', async () => {
    const ensured: string[] = [];
    const pools: Record<string, ReturnType<typeof fakePool>> = { busy: fakePool(1) };
    const m = manager({ warmupLeadTime: 0 }, fakeSupervisor(pools, ensured));
    m.registerPool('busy', spec('busy', { minReplicas: 1, maxReplicas: 4, targetPending: 0, scaleDownDelay: 0 }));
    m.registerPool('cold', spec('cold'));
    // 90 calls in this hour → smoothed (90+0+0)/3 = 30 → desired 4 (capped at maxReplicas).
    for (let i = 0; i < 90; i++) m.recordCall('busy', 1, false);
    for (let i = 0; i < 3; i++) m.recordCall('cold', 1, false);
    await m.checkPredictiveScaling(Context.background());
    expect(pools.busy.current).toBe(4);
    expect(ensured).toEqual(['cold']);
  });

  it('preWarmPool grows a registered pool', async () => {
    const pools: Record<string, ReturnType<typeof fakePool>> = {};
    const m = manager({}, fakeSupervisor(pools));
    m.registerPool('p', spec('p'));
    await m.preWarmPool(Context.background(), 'p', 3);
    expect(pools.p.current).toBe(3);
    await expect(m.preWarmPool(Context.background(), 'unknown', 3)).resolves.toBeUndefined();
  });
});

describe('IdlePoolTracker', () => {
  it('scales to zero after the idle timeout, then honours the cooldown', async () => {
    const tracker = new IdlePoolTracker({ enabled: true, idleTimeout: 100, gracePeriod: 50, cooldownPeriod: 200 }, logger);
    tracker.recordActivity('test-pool');
    expect(tracker.shouldScaleToZero('test-pool')).toBe(false);
    await sleep(150);
    expect(tracker.shouldScaleToZero('test-pool')).toBe(true);
    tracker.recordScaleDown('test-pool', 0);
    tracker.recordActivity('test-pool');
    await sleep(150);
    expect(tracker.shouldScaleToZero('test-pool')).toBe(false);
  });

  it('never scales when disabled', async () => {
    const tracker = new IdlePoolTracker({ enabled: false, idleTimeout: 100, gracePeriod: 0, cooldownPeriod: 0 }, logger);
    tracker.recordActivity('test-pool');
    await sleep(150);
    expect(tracker.shouldScaleToZero('test-pool')).toBe(false);
  });

  it('reports idle stats per pool', () => {
    const tracker = new IdlePoolTracker({ enabled: true, idleTimeout: 60_000, gracePeriod: 0, cooldownPeriod: 0 }, logger);
    tracker.recordActivity('pool-1');
    tracker.recordActivity('pool-2');
    tracker.recordScaleUp('pool-1', 3);
    tracker.recordScaleDown('pool-2', 1);
    const stats = tracker.getIdleStats();
    expect(Object.keys(stats)).toHaveLength(2);
    expect(stats['pool-1'].CurrentReplicas).toBe(3);
    expect(stats['pool-2'].CurrentReplicas).toBe(1);
  });
});

describe('helpers', () => {
  it('WarmPoolMetrics snapshot', () => {
    const metrics = new WarmPoolMetrics();
    metrics.recordColdStart(500);
    metrics.recordColdStart(600);
    metrics.recordWarmStart(50);
    metrics.recordWarmStart(60);
    metrics.recordWarmStart(70);
    metrics.recordScaleUp();
    metrics.recordScaleDown();
    metrics.recordIdleTimeout();
    metrics.recordPredictivePreWarm();
    expect(metrics.snapshot()).toEqual({
      ColdStartCount: 2,
      WarmStartCount: 3,
      AvgColdStartLatencyMs: 550,
      AvgWarmStartLatencyMs: 60,
      ScaleUpCount: 1,
      ScaleDownCount: 1,
      IdleTimeoutCount: 1,
      PredictivePreWarmCount: 1,
    });
  });

  it.each<[string, number[], number[]]>([
    ['empty', [], []],
    ['single', [5], [5]],
    ['sorted', [1, 2, 3], [1, 2, 3]],
    ['reverse', [3, 2, 1], [1, 2, 3]],
    ['random', [5, 2, 8, 1, 9], [1, 2, 5, 8, 9]],
  ])('sortInt64s %s', (_name, input, want) => {
    const copy = [...input];
    sortInt64s(copy);
    expect(copy).toEqual(want);
  });

  it('formats times like Go', () => {
    expect(formatRFC3339Nano(0)).toBe('0001-01-01T00:00:00Z');
    expect(formatRFC3339Nano(Date.UTC(2026, 0, 2, 3, 4, 5, 120))).toBe('2026-01-02T03:04:05.12Z');
    expect(formatRFC3339Nano(Date.UTC(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02T03:04:05Z');
  });

  it('parses the warmPool block of a manifest', () => {
    const m = parseManifest(`
apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: warm-pool-test
spec:
  command: ["echo", "hello"]
  scaling:
    minReplicas: 0
    maxReplicas: 10
    targetPending: 5
    scaleDownDelay: 30s
    warmPool:
      scaleToZero: true
      idleTimeout: 5m
      minWarmPods: 1
      coldStartTarget: 500ms
      predictiveScaling: true
      warmupLeadTime: 30s
  tools:
    - name: test
      description: Test tool
`);
    expect(m.spec.scaling?.warmPool).toEqual({
      scaleToZero: true,
      idleTimeout: 300_000,
      minWarmPods: 1,
      coldStartTarget: 500,
      predictiveScaling: true,
      warmupLeadTime: 30_000,
    });
  });
});
