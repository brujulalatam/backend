// Port of internal/supervisor/pool_test.go (and the plain tests of pool_bench_test.go) against the JS test pod.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@/common/context';
import { discardLogger } from '@/common/logger';
import type { PodSpec, ScalingSpec } from '@/registry/manifest';
import { PodState } from '@/supervisor/pod';
import { LatencyTracker, PodPool } from '@/supervisor/pool';
import { FIXTURES_DIR, ProcessTracker, podSpec, waitFor } from '@test/helpers/proc-pods';

const logger = discardLogger();
const bg = Context.background();
const tracker = new ProcessTracker();
const pools: PodPool[] = [];
const defaultInterval = PodPool.autoScaleInterval;

function scaling(s: Partial<ScalingSpec>): ScalingSpec {
  return { minReplicas: 0, maxReplicas: 0, targetPending: 0, scaleDownDelay: 0, ...s };
}

/** Go's testSpec(replicas). */
function testSpec(replicas: number): PodSpec {
  const spec = podSpec({ callTimeout: 30_000, shutdownTimeout: 5000 });
  if (replicas > 1) spec.scaling = scaling({ minReplicas: replicas, maxReplicas: replicas });
  return spec;
}

function newPool(name: string, spec: PodSpec): PodPool {
  const pool = new PodPool(name, spec, logger, undefined, tracker.factory());
  pools.push(pool);
  return pool;
}

async function started(name: string, spec: PodSpec): Promise<PodPool> {
  const pool = newPool(name, spec);
  await pool.start(bg);
  return pool;
}

afterEach(async () => {
  PodPool.autoScaleInterval = defaultInterval;
  for (const pool of pools.splice(0)) await pool.shutdown(bg).catch(() => undefined);
  expect(await tracker.reap()).toEqual([]);
});

describe('PodPool', () => {
  it('single replica answers ping (TestPodPool_SingleReplica)', async () => {
    const pool = await started('test-pod', testSpec(1));
    expect(pool.size()).toBe(1);
    const result = (await pool.acquire().call(bg, 'ping')) as Record<string, string>;
    expect(result.status).toBe('ok');
    expect(result.replica).toBe('test-pod-0');
  });

  it('starts every replica (TestPodPool_MultipleReplicas)', async () => {
    const pool = await started('test-pod', testSpec(3));
    expect(pool.size()).toBe(3);
    expect(pool.healthyCount()).toBe(3);
  });

  it('distributes acquires round-robin (TestPodPool_RoundRobin)', async () => {
    const pool = await started('test-pod', testSpec(3));
    const replicas = new Map<string, number>();
    for (let i = 0; i < 9; i++) {
      const resp = (await pool.acquire().call(bg, 'ping')) as Record<string, string>;
      replicas.set(resp.replica, (replicas.get(resp.replica) ?? 0) + 1);
    }
    expect(replicas.size).toBe(3);
    for (const count of replicas.values()) expect(count).toBe(3);
  });

  it('handles 100 concurrent calls on every replica (TestPodPool_ConcurrentCalls)', async () => {
    const pool = await started('test-pod', testSpec(4));
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, async () => {
        const [pod, release] = pool.acquireWithTracking();
        try {
          const resp = (await pod.call(bg, 'echo', { test: true })) as Record<string, unknown>;
          return resp.handled_by as string;
        } finally {
          release();
        }
      }),
    );
    const errors = results.filter((r) => r.status === 'rejected');
    expect(errors).toEqual([]);
    const replicas = new Set(results.map((r) => (r as PromiseFulfilledResult<string>).value));
    expect(replicas.size).toBeGreaterThanOrEqual(4);
  });

  it('tracks pending acquisitions (TestPodPool_PendingTracking)', async () => {
    const pool = await started('test-pod', testSpec(2));
    expect(pool.getPendingCount()).toBe(0);
    const [, release1] = pool.acquireWithTracking();
    expect(pool.getPendingCount()).toBe(1);
    const [, release2] = pool.acquireWithTracking();
    expect(pool.getPendingCount()).toBe(2);
    release1();
    expect(pool.getPendingCount()).toBe(1);
    release2();
    expect(pool.getPendingCount()).toBe(0);
  });

  it('skips a crashed replica (TestPodPool_CrashRecovery)', async () => {
    const pool = await started('test-pod', testSpec(2));
    await expect(pool.acquire().call(bg, 'crash')).rejects.toThrow('pod test-pod died while waiting for response');
    await sleep(200);
    expect(pool.healthyCount()).toBe(1);
    const resp = (await pool.acquire().call(bg, 'ping')) as Record<string, string>;
    expect(resp.status).toBe('ok');
  });

  it('scales between min and max (TestPodPool_ScaleUpDown)', async () => {
    const pool = await started('test-pod', podSpec({ callTimeout: 30_000, shutdownTimeout: 5000, scaling: scaling({ minReplicas: 2, maxReplicas: 5 }) }));
    expect(pool.size()).toBe(2);
    await pool.scaleUp(bg);
    expect(pool.size()).toBe(3);
    await pool.scaleUp(bg);
    await pool.scaleUp(bg);
    expect(pool.size()).toBe(5);
    await expect(pool.scaleUp(bg)).rejects.toThrow('pool test-pod at max size 5');
    await pool.scaleDown(bg);
    await sleep(100);
    expect(pool.size()).toBe(4);
    await pool.scaleDown(bg);
    await pool.scaleDown(bg);
    await sleep(100);
    expect(pool.size()).toBe(2);
    await expect(pool.scaleDown(bg)).rejects.toThrow('pool test-pod at min size 2');
  });

  it('reports every replica as running (TestPodPool_Status)', async () => {
    const pool = await started('test-pod', testSpec(2));
    const statuses = pool.status();
    expect(statuses).toHaveLength(2);
    for (const s of statuses) expect(s.state).toBe(PodState.Running);
  });

  it('accepts an inter-pod handler (TestPodPool_SetInterPodHandler)', async () => {
    const pool = await started('test-pod', testSpec(1));
    pool.setInterPodHandler(async () => ({ handled: true }));
  });

  it('accepts a contract-aware inter-pod handler (TestPodPool_SetInterPodHandlerWithContract)', async () => {
    const pool = await started('test-pod', testSpec(1));
    pool.setInterPodHandlerWithContract(async () => ({ handled: true }));
  });

  it('starts with no pending calls (TestPodPool_PendingCount)', async () => {
    const pool = await started('test-pod', testSpec(1));
    expect(pool.getPendingCount()).toBe(0);
  });

  it('starts with the auto-scaler and survives a cancelled context (TestPodPool_WithAutoScaler)', async () => {
    const [ctx, cancel] = bg.withCancel();
    const pool = newPool('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 3, targetPending: 5, scaleDownDelay: 1000 }) }));
    await pool.start(ctx);
    expect(pool.size()).toBe(1);
    cancel();
    await sleep(50);
  });

  it('fails to acquire when every replica crashed (TestAcquire_AllPodsUnhealthy)', async () => {
    const pool = await started('test-pod', testSpec(2));
    for (let i = 0; i < pool.size(); i++) {
      let pod;
      try {
        pod = pool.acquire();
      } catch {
        continue;
      }
      await pod.call(bg, 'crash').catch(() => undefined);
    }
    await sleep(300);
    expect(pool.healthyCount()).toBe(0);
    expect(() => pool.acquire()).toThrow('pool test-pod has no healthy pods');
  });

  it('scales up while pending calls exceed the target (TestAutoScaler_ScalesUp_WhenPendingHigh)', async () => {
    // Go ticks every 5 s; the port lowers the tick so the test can watch the scale-up happen.
    PodPool.autoScaleInterval = 50;
    const pool = await started('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 3, targetPending: 2, scaleDownDelay: 10_000 }) }));
    expect(pool.size()).toBe(1);
    const calls = Array.from({ length: 10 }, async () => {
      let pod;
      let release;
      try {
        [pod, release] = pool.acquireWithTracking();
      } catch {
        return;
      }
      try {
        await pod.call(bg, 'slow_call', { duration_ms: 200 });
      } finally {
        release();
      }
    });
    expect(await waitFor(() => pool.size() >= 2, 1500)).toBe(true);
    await Promise.allSettled(calls);
    expect(pool.size()).toBeGreaterThanOrEqual(1);
  });

  it('scales down idle replicas after the delay (TestAutoScaler_ScalesDown_WithDelay)', async () => {
    PodPool.autoScaleInterval = 50;
    const pool = await started('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 3, targetPending: 1, scaleDownDelay: 100 }) }));
    await pool.scaleUp(bg);
    await pool.scaleUp(bg);
    expect(pool.size()).toBeGreaterThanOrEqual(2);
    // Go only logs the final size; with a fast tick the idle pool must shrink back to its minimum.
    expect(await waitFor(() => pool.size() === 1, 3000)).toBe(true);
  });

  it('stops the auto-scaler and every pod on shutdown (TestShutdown_StopsAutoScalerFirst)', async () => {
    const pool = newPool('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 3, targetPending: 5, scaleDownDelay: 1000 }) }));
    await pool.start(bg);
    await pool.shutdown(bg);
    expect(pool.size()).toBe(0);
  });

  it('enforces maxReplicas (TestPool_MaxReplicasEnforced)', async () => {
    const pool = await started('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 2 }) }));
    await pool.scaleUp(bg);
    await expect(pool.scaleUp(bg)).rejects.toThrow('pool test-pod at max size 2');
  });

  it('enforces minReplicas (TestPool_MinReplicasEnforced)', async () => {
    const pool = await started('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 2, maxReplicas: 3 }) }));
    expect(pool.size()).toBe(2);
    await expect(pool.scaleDown(bg)).rejects.toThrow('pool test-pod at min size 2');
  });

  it('raises maxSize to minSize (TestNewPodPool_MaxLessThanMin)', () => {
    const pool = newPool('test-pod', podSpec({ scaling: scaling({ minReplicas: 3, maxReplicas: 1 }) }));
    expect(pool.minSize).toBe(3);
    expect(pool.maxSize).toBe(3);
  });

  it('builds without a runtime registry (TestNewPodPool_NilLogger)', () => {
    // TS has no nil logger; the closest case is the optional runtime registry and factory.
    const pool = new PodPool('test-pod', testSpec(1), logger);
    expect(pool).toBeInstanceOf(PodPool);
    expect(pool.size()).toBe(0);
  });

  it('fails to start with a bad command and keeps no pods (TestPool_Start_SpawnError)', async () => {
    const pool = newPool('bad-pod', podSpec({ name: 'bad-pod', command: ['nonexistent-command'], scaling: scaling({ minReplicas: 2, maxReplicas: 2 }) }));
    await expect(pool.start(bg)).rejects.toThrow('spawn replica 0: start process: exec: "nonexistent-command": executable file not found in $PATH');
    expect(pool.size()).toBe(0);
  });

  it('stays healthy with a fast health check (TestPool_WithHealthCheck)', async () => {
    const pool = await started('test-pod', podSpec({ callTimeout: 30_000, healthCheck: { enabled: true, interval: 100 } }));
    await sleep(250);
    expect(pool.healthyCount()).toBe(1);
  });

  it('starts with the default health-check interval (TestPool_WithHealthCheck_DefaultInterval)', async () => {
    const pool = await started('test-pod', podSpec({ callTimeout: 30_000, healthCheck: { enabled: true, interval: 0 } }));
    expect(pool.healthyCount()).toBe(1);
  });

  it('cannot acquire from an empty pool (TestPool_Acquire_EmptyPool)', () => {
    const pool = newPool('test-pod', testSpec(1));
    expect(() => pool.acquire()).toThrow('pool test-pod has no pods');
  });

  it('cannot acquire with tracking from an empty pool (TestPool_AcquireWithTracking_Error)', () => {
    const pool = newPool('test-pod', testSpec(1));
    expect(() => pool.acquireWithTracking()).toThrow('pool test-pod has no pods');
    expect(pool.getPendingCount()).toBe(0);
  });

  it('reports a spawn failure while scaling up (TestPool_ScaleUp_SpawnError)', async () => {
    const pool = await started('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 3 }) }));
    pool.spec.command = ['nonexistent-command-for-scale-test'];
    await expect(pool.scaleUp(bg)).rejects.toThrow('spawn new replica: start process: exec: "nonexistent-command-for-scale-test": executable file not found in $PATH');
    expect(pool.size()).toBe(1);
  });

  it('runs the command from the workdir (TestPool_WithWorkdir)', async () => {
    const pool = await started('test-pod', podSpec({ command: ['node', './testpod.mjs'], workdir: FIXTURES_DIR, callTimeout: 30_000 }));
    const resp = (await pool.acquire().call(bg, 'ping')) as Record<string, string>;
    expect(resp.status).toBe('ok');
  });

  it('acquires with latency tracking (TestPool_AcquireWithLatencyTracking)', async () => {
    const pool = await started('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 3, latency: { targetP95: 100 } }) }));
    const [pod, release] = pool.acquireWithLatencyTracking();
    expect(pool.getPendingCount()).toBe(1);
    await pod.call(bg, 'ping');
    release(50);
    expect(pool.getPendingCount()).toBe(0);
    expect(pool.latencyTracker!.getCount()).toBe(1);
  });

  it('starts with latency and pending scaling configured (TestAutoScaler_LatencyAndPendingCombined)', async () => {
    const pool = await started(
      'test-pod',
      podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 5, targetPending: 3, scaleDownDelay: 100, latency: { targetP95: 100, scaleUpThreshold: 2 } }) }),
    );
    expect(pool.size()).toBe(1);
  });

  it('records latency violations without an auto-scaler (TestAutoScaler_LatencyBased)', async () => {
    // Go sleeps 12 s and only logs the size. Without targetPending the auto-scaler never starts (Go and port alike), so
    // the pool must stay at one replica; a fast tick keeps the check short.
    PodPool.autoScaleInterval = 50;
    const pool = await started(
      'test-pod',
      podSpec({
        callTimeout: 30_000,
        scaling: scaling({ minReplicas: 1, maxReplicas: 3, scaleDownDelay: 10_000, latency: { targetP95: 50, scaleUpThreshold: 2, scaleDownThreshold: 5, windowSize: 100 } }),
      }),
    );
    expect(pool.size()).toBe(1);
    for (let i = 0; i < 100; i++) pool.recordLatency(200);
    await sleep(300);
    expect(pool.size()).toBe(1);
    expect(pool.getLatencyPercentiles()).toEqual([200, 200, 200]);
  });

  it('spreads high concurrency over eight replicas (TestHighConcurrencyLoad, pool_bench_test.go)', async () => {
    const pool = await started('load-test', podSpec({ name: 'load-test', callTimeout: 60_000, shutdownTimeout: 5000, scaling: scaling({ minReplicas: 8, maxReplicas: 8 }) }));
    for (let i = 0; i < 8; i++) await pool.acquire().call(bg, 'ping');
    let failed = 0;
    const counts = new Map<string, number>();
    await Promise.all(
      Array.from({ length: 1000 }, async (_, i) => {
        let pod;
        let release;
        try {
          [pod, release] = pool.acquireWithTracking();
        } catch {
          failed++;
          return;
        }
        try {
          const resp = (await pod.call(bg, 'echo', { i })) as Record<string, unknown>;
          const replica = resp.handled_by as string;
          counts.set(replica, (counts.get(replica) ?? 0) + 1);
        } catch {
          failed++;
        } finally {
          release();
        }
      }),
    );
    expect(failed).toBeLessThanOrEqual(10);
    expect(counts.size).toBe(8);
  });
});

describe('PodPool without processes', () => {
  it('initializes the latency tracker from the config (TestPool_LatencyTrackerInit)', () => {
    const pool = newPool('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 3, latency: { targetP95: 100, windowSize: 50 } }) }));
    expect(pool.latencyTracker).toBeDefined();
    expect(pool.latencyTracker!.windowSize).toBe(50);
  });

  it('has no latency tracker without latency config (TestPool_LatencyTrackerNotInitWithoutConfig)', () => {
    const pool = newPool('test-pod', podSpec({ scaling: scaling({ minReplicas: 1, maxReplicas: 3, targetPending: 5 }) }));
    expect(pool.latencyTracker).toBeUndefined();
  });

  it('records latencies into percentiles (TestPool_RecordLatency)', () => {
    const pool = newPool('test-pod', podSpec({ callTimeout: 30_000, scaling: scaling({ minReplicas: 1, maxReplicas: 3, latency: { targetP95: 100 } }) }));
    pool.recordLatency(10);
    pool.recordLatency(20);
    pool.recordLatency(30);
    expect(pool.getLatencyPercentiles()).toEqual([20, 30, 30]);
  });

  it('returns zero percentiles without a tracker (TestPool_RecordLatency_NoTracker)', () => {
    const pool = newPool('test-pod', podSpec());
    pool.recordLatency(100);
    expect(pool.getLatencyPercentiles()).toEqual([0, 0, 0]);
  });

  it('skips the throughput, latency and slow-workload comparisons (pool_bench_test.go)', () => {
    // TestPoolThroughputComparison, TestPoolLatencyComparison and TestSlowWorkloadComparison only log timings (no
    // assertions) and BenchmarkPodPool is a benchmark: they are not ported.
    expect(true).toBe(true);
  });
});

describe('LatencyTracker', () => {
  it('counts recordings (TestLatencyTracker_Record)', () => {
    const tracker = new LatencyTracker(100);
    tracker.record(10);
    tracker.record(20);
    tracker.record(30);
    expect(tracker.getCount()).toBe(3);
  });

  it('computes percentiles (TestLatencyTracker_Percentiles)', () => {
    const tracker = new LatencyTracker(100);
    for (let i = 1; i <= 100; i++) tracker.record(i);
    const [p50, p95, p99] = tracker.percentiles();
    expect(p50).toBeGreaterThanOrEqual(45);
    expect(p50).toBeLessThanOrEqual(55);
    expect(p95).toBeGreaterThanOrEqual(90);
    expect(p95).toBeLessThanOrEqual(99);
    expect(p99).toBeGreaterThanOrEqual(95);
    expect(p99).toBeLessThanOrEqual(100);
    expect([p50, p95, p99]).toEqual([51, 96, 100]);
  });

  it('returns zeros when empty (TestLatencyTracker_EmptyPercentiles)', () => {
    expect(new LatencyTracker(100).percentiles()).toEqual([0, 0, 0]);
  });

  it('keeps only the window (TestLatencyTracker_RingBuffer)', () => {
    const tracker = new LatencyTracker(10);
    for (let i = 1; i <= 10; i++) tracker.record(i);
    expect(tracker.getCount()).toBe(10);
    for (let i = 100; i <= 105; i++) tracker.record(i);
    expect(tracker.getCount()).toBe(10);
    const [p50] = tracker.percentiles();
    expect(p50).toBeGreaterThanOrEqual(50);
  });

  it('defaults the window to 100 (TestLatencyTracker_DefaultWindowSize)', () => {
    expect(new LatencyTracker(0).windowSize).toBe(100);
    expect(new LatencyTracker(-5).windowSize).toBe(100);
  });
});
