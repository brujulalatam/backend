// Port of internal/supervisor/supervisor_test.go against the JS test pod.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@/common/context';
import { Logger, discardLogger } from '@/common/logger';
import type { PodSpec } from '@/registry/manifest';
import { PodState } from '@/supervisor/pod';
import { Supervisor } from '@/supervisor/supervisor';
import { ProcessTracker, podSpec } from '@test/helpers/proc-pods';

const bg = Context.background();
const tracker = new ProcessTracker();
const supervisors: Supervisor[] = [];

function newSupervisor(logger: Logger = discardLogger()): Supervisor {
  const sup = new Supervisor(logger, tracker.factory());
  supervisors.push(sup);
  return sup;
}

function spec(overrides: Partial<PodSpec> = {}): PodSpec {
  return podSpec({ callTimeout: 30_000, ...overrides });
}

afterEach(async () => {
  for (const sup of supervisors.splice(0)) await sup.shutdown(bg).catch(() => undefined);
  expect(await tracker.reap()).toEqual([]);
});

describe('Supervisor without pools', () => {
  it('builds with a logger (TestNew)', () => {
    const lines: string[] = [];
    const sup = newSupervisor(new Logger({ level: 'info', json: false, write: (line) => lines.push(line) }));
    expect(sup).toBeInstanceOf(Supervisor);
  });

  it('has no pool for an unknown name (TestSupervisor_GetPool_Empty)', () => {
    expect(newSupervisor().getPool('nonexistent')).toBeUndefined();
  });

  it('has no pod for an unknown name (TestSupervisor_GetPod_Empty)', () => {
    expect(newSupervisor().getPod('nonexistent')).toBeUndefined();
  });

  it('reports an empty status (TestSupervisor_Status_Empty)', () => {
    expect(newSupervisor().status()).toEqual({});
  });

  it('reports an empty pool status (TestSupervisor_PoolStatus_Empty)', () => {
    expect(newSupervisor().poolStatus()).toEqual({});
  });

  it('shuts down cleanly (TestSupervisor_Shutdown_Empty)', async () => {
    await expect(newSupervisor().shutdown(bg)).resolves.toBeUndefined();
  });

  it('fails to terminate an unknown pod (TestSupervisor_TerminatePod_NotFound)', async () => {
    await expect(newSupervisor().terminatePod(bg, 'nonexistent')).rejects.toThrow('pod not found: nonexistent');
  });

  it('accepts an inter-pod handler (TestSupervisor_SetInterPodHandler)', () => {
    newSupervisor().setInterPodHandler(async () => null);
  });

  it('accepts a contract-aware inter-pod handler (TestSupervisor_SetInterPodHandlerWithContract)', () => {
    newSupervisor().setInterPodHandlerWithContract(async () => null);
  });

  it('pre-warms nothing for an empty list (TestSupervisor_PreWarmPods_Empty)', async () => {
    const sup = newSupervisor();
    await expect(sup.preWarmPods(bg, [])).resolves.toBeUndefined();
  });
});

describe('Supervisor with pools', () => {
  it('creates a pool once and reuses it (TestSupervisor_EnsurePool)', async () => {
    const sup = newSupervisor();
    const s = spec({ shutdownTimeout: 5000 });
    const pool = await sup.ensurePool(bg, 'test-pool', s);
    expect(pool).toBeDefined();
    const pool2 = await sup.ensurePool(bg, 'test-pool', s);
    expect(pool2).toBe(pool);
    expect(Object.keys(sup.poolStatus())).toHaveLength(1);
  });

  it('returns the ensured pool (TestSupervisor_GetPool_AfterEnsure)', async () => {
    const sup = newSupervisor();
    const pool1 = await sup.ensurePool(bg, 'test-pool', spec());
    expect(sup.getPool('test-pool')).toBe(pool1);
  });

  it('pre-warms every spec (TestSupervisor_PreWarmPods)', async () => {
    const sup = newSupervisor();
    await sup.preWarmPods(bg, [spec({ name: 'test-pod-1' }), spec({ name: 'test-pod-2' })]);
    expect(Object.keys(sup.poolStatus()).sort()).toEqual(['test-pod-1', 'test-pod-2']);
  });

  it('pre-warms with a logger and a startup timeout (TestSupervisor_PreWarmPods_WithLogger)', async () => {
    const lines: string[] = [];
    const sup = newSupervisor(new Logger({ level: 'info', json: false, write: (line) => lines.push(line) }));
    await sup.preWarmPods(bg, [spec({ startupTimeout: 10_000 })]);
    expect(Object.keys(sup.poolStatus())).toHaveLength(1);
    expect(lines.some((l) => l.includes('msg="pod pool prewarmed"') && l.includes('pod=test-pod') && l.includes('replicas=1'))).toBe(true);
  });

  it('drops every pool on shutdown (TestSupervisor_Shutdown_WithPools)', async () => {
    const sup = newSupervisor();
    await sup.ensurePool(bg, 'test-pool', spec());
    await expect(sup.shutdown(bg)).resolves.toBeUndefined();
    expect(sup.poolStatus()).toEqual({});
  });

  it('reports pod status (TestSupervisor_Status_WithPods)', async () => {
    const sup = newSupervisor();
    await sup.ensurePool(bg, 'test-pool', spec({ scaling: { minReplicas: 2, maxReplicas: 2, targetPending: 0, scaleDownDelay: 0 } }));
    await sleep(100);
    const status = sup.status();
    expect(Object.keys(status).length).toBeGreaterThanOrEqual(1);
    const pools = sup.poolStatus();
    expect(pools['test-pool']).toMatchObject({ name: 'test-pool', size: 2, healthyCount: 2, pending: 0 });
    expect(pools['test-pool'].pods).toHaveLength(2);
  });

  it('returns a running pod (TestSupervisor_EnsurePod)', async () => {
    const sup = newSupervisor();
    const pod = await sup.ensurePod(bg, 'test-pool', spec());
    expect(pod.name).not.toBe('');
    expect(pod.status().state).toBe(PodState.Running);
  });

  it('returns a pod after ensuring the pool (TestSupervisor_GetPod_AfterEnsure)', async () => {
    const sup = newSupervisor();
    await sup.ensurePool(bg, 'test-pool', spec());
    expect(sup.getPod('test-pool')).toBeDefined();
  });

  it('terminates a pool (TestSupervisor_TerminatePod_Success)', async () => {
    const sup = newSupervisor();
    await sup.ensurePool(bg, 'test-pool', spec());
    await expect(sup.terminatePod(bg, 'test-pool')).resolves.toBeUndefined();
    expect(sup.getPool('test-pool')).toBeUndefined();
  });

  it('sets an inter-pod handler on existing pools (TestSupervisor_SetInterPodHandler_WithPools)', async () => {
    const sup = newSupervisor();
    await sup.ensurePool(bg, 'test-pool', spec());
    sup.setInterPodHandler(async () => ({ handled: true }));
  });

  it('sets a contract-aware handler on existing pools (TestSupervisor_SetInterPodHandlerWithContract_WithPools)', async () => {
    const sup = newSupervisor();
    await sup.ensurePool(bg, 'test-pool', spec());
    sup.setInterPodHandlerWithContract(async () => ({ handled: true }));
  });

  it('hands the inter-pod handler to new pools (TestSupervisor_EnsurePool_WithInterPodHandler)', async () => {
    const sup = newSupervisor();
    const calls: string[] = [];
    sup.setInterPodHandler(async (_ctx, sourcePod, targetTool) => {
      calls.push(`${sourcePod}->${targetTool}`);
      return { handled: true };
    });
    const pool = await sup.ensurePool(bg, 'test-pool', spec());
    expect(pool).toBeDefined();
    // The test pod's call_external sends an inter-pod request, which must reach the handler.
    await pool.acquire().call(bg, 'call_external', { tool: 'other_tool' });
    await expect.poll(() => calls).toEqual(['test-pool->other_tool']);
  });

  it('hands the contract-aware handler to new pools (TestSupervisor_EnsurePool_WithInterPodHandlerWithContract)', async () => {
    const sup = newSupervisor();
    const calls: string[] = [];
    sup.setInterPodHandlerWithContract(async (_ctx, sourcePod, targetTool) => {
      calls.push(`${sourcePod}->${targetTool}`);
      return { handled: true };
    });
    const pool = await sup.ensurePool(bg, 'test-pool', spec());
    expect(pool).toBeDefined();
    await pool.acquire().call(bg, 'call_external', { tool: 'other_tool' });
    await expect.poll(() => calls).toEqual(['test-pool->other_tool']);
  });

  it('recreates a pool whose pods all crashed (TestEnsurePool_RecreatesUnhealthyPool)', async () => {
    const sup = newSupervisor();
    const s = spec();
    const pool1 = await sup.ensurePool(bg, 'test-pool', s);
    await pool1.acquire().call(bg, 'crash').catch(() => undefined);
    await sleep(300);
    expect(pool1.healthyCount()).toBe(0);
    const pool2 = await sup.ensurePool(bg, 'test-pool', s);
    expect(pool2).not.toBe(pool1);
    expect(pool2.healthyCount()).toBeGreaterThan(0);
  });

  it('returns the first pre-warm error and still warms the rest (TestPreWarmPods_CapturesFirstError)', async () => {
    const sup = newSupervisor(new Logger({ level: 'error', json: false, write: () => undefined }));
    const err = await sup
      .preWarmPods(bg, [spec({ name: 'bad-pod', command: ['nonexistent-command-that-fails'], startupTimeout: 1000 }), spec({ name: 'good-pod' })])
      .then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toBe(
      'prewarm bad-pod: start pool bad-pod: spawn replica 0: start process: exec: "nonexistent-command-that-fails": executable file not found in $PATH',
    );
    expect(sup.getPool('good-pod')?.size()).toBe(1);
  });

  it('pre-warms every replica (TestPreWarmPods_WithScaling)', async () => {
    const sup = newSupervisor();
    await sup.preWarmPods(bg, [spec({ name: 'scaled-pod', scaling: { minReplicas: 2, maxReplicas: 2, targetPending: 0, scaleDownDelay: 0 } })]);
    const pool = sup.getPool('scaled-pod');
    expect(pool).toBeDefined();
    expect(pool!.size()).toBe(2);
  });
});
