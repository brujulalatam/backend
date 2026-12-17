import type { Context } from '@/common/context';
import type { Logger } from '@/common/logger';
import { DefaultStartupTimeout, type PodSpec } from '@/registry/manifest';
import {
  setGlobalProgressHandler,
  type InterPodCallHandler,
  type InterPodCallHandlerWithContract,
  type PodInterface,
  type PodStatus,
  type ProgressListener,
} from '@/supervisor/pod';
import { PodPool, defaultPodFactory, type PodFactory } from '@/supervisor/pool';
import type { RuntimeRegistry } from '@/supervisor/runtime-adapter';

export interface PoolStatus {
  name: string;
  size: number;
  healthyCount: number;
  pending: number;
  pods: PodStatus[];
}

/** Owns every pod pool: lazy start, restart of unhealthy pools, pre-warm, progress bus (Go: supervisor). */
export class Supervisor {
  private pools = new Map<string, PodPool>();
  private interPodHandler?: InterPodCallHandler;
  private interPodHandlerWithContract?: InterPodCallHandlerWithContract;
  private runtimeRegistry?: RuntimeRegistry;
  private readonly progressSubs = new Set<ProgressListener>();
  /** Serializes pool creation like the Go write lock. */
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly logger: Logger,
    private readonly podFactory: PodFactory = defaultPodFactory,
  ) {
    setGlobalProgressHandler((event) => this.emitProgress(event));
  }

  subscribeProgress(listener: ProgressListener): () => void {
    this.progressSubs.add(listener);
    return () => this.progressSubs.delete(listener);
  }

  emitProgress(event: unknown): void {
    for (const sub of this.progressSubs) {
      try {
        sub(event);
      } catch {
        // Subscribers never break the emitter.
      }
    }
  }

  setRuntimeRegistry(registry: RuntimeRegistry): void {
    this.runtimeRegistry = registry;
  }

  setInterPodHandler(handler: InterPodCallHandler): void {
    this.interPodHandler = handler;
    for (const pool of this.pools.values()) pool.setInterPodHandler(handler);
  }

  setInterPodHandlerWithContract(handler: InterPodCallHandlerWithContract): void {
    this.interPodHandlerWithContract = handler;
    for (const pool of this.pools.values()) pool.setInterPodHandlerWithContract(handler);
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  /** Returns a healthy pool, (re)creating it when it has no running pod. */
  async ensurePool(ctx: Context, podName: string, spec: PodSpec): Promise<PodPool> {
    const existing = this.pools.get(podName);
    if (existing && existing.healthyCount() > 0) return existing;
    return this.withLock(async () => {
      const current = this.pools.get(podName);
      if (current) {
        if (current.healthyCount() > 0) return current;
        await current.shutdown(ctx).catch(() => undefined);
        this.pools.delete(podName);
      }
      const pool = new PodPool(podName, spec, this.logger, this.runtimeRegistry, this.podFactory);
      if (this.interPodHandlerWithContract) pool.setInterPodHandlerWithContract(this.interPodHandlerWithContract);
      else if (this.interPodHandler) pool.setInterPodHandler(this.interPodHandler);
      try {
        await pool.start(ctx);
      } catch (err) {
        throw new Error(`start pool ${podName}: ${(err as Error).message}`, { cause: err });
      }
      this.pools.set(podName, pool);
      return pool;
    });
  }

  async ensurePod(ctx: Context, podName: string, spec: PodSpec): Promise<PodInterface> {
    const pool = await this.ensurePool(ctx, podName, spec);
    return pool.acquire();
  }

  getPool(podName: string): PodPool | undefined {
    return this.pools.get(podName);
  }

  getPod(podName: string): PodInterface | undefined {
    const pool = this.pools.get(podName);
    if (!pool) return undefined;
    try {
      return pool.acquire();
    } catch {
      return undefined;
    }
  }

  async terminatePod(ctx: Context, podName: string): Promise<void> {
    const pool = this.pools.get(podName);
    if (!pool) throw new Error(`pod not found: ${podName}`);
    this.pools.delete(podName);
    await pool.shutdown(ctx);
  }

  async shutdown(ctx: Context): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools = new Map();
    let firstErr: unknown;
    for (const pool of pools) {
      try {
        await pool.shutdown(ctx);
      } catch (err) {
        firstErr ??= err;
      }
    }
    if (firstErr) throw firstErr;
  }

  status(): Record<string, PodStatus> {
    const result: Record<string, PodStatus> = {};
    for (const pool of this.pools.values()) {
      for (const s of pool.status()) result[s.name] = s;
    }
    return result;
  }

  poolStatus(): Record<string, PoolStatus> {
    const result: Record<string, PoolStatus> = {};
    for (const [name, pool] of this.pools) {
      result[name] = { name, size: pool.size(), healthyCount: pool.healthyCount(), pending: pool.getPendingCount(), pods: pool.status() };
    }
    return result;
  }

  /** Starts preWarm pools and pings one pod of each (5 s). Returns the first error, after trying every pod. */
  async preWarmPods(ctx: Context, specs: PodSpec[]): Promise<void> {
    if (specs.length === 0) return;
    this.logger.info('prewarming pods', { count: specs.length });
    let firstErr: Error | undefined;
    for (const spec of specs) {
      const timeout = spec.startupTimeout || DefaultStartupTimeout;
      const [podCtx, cancel] = ctx.withTimeout(timeout);
      let pool: PodPool;
      try {
        pool = await this.ensurePool(podCtx, spec.name, spec);
      } catch (err) {
        this.logger.error('prewarm failed', { pod: spec.name, error: (err as Error).message });
        firstErr ??= new Error(`prewarm ${spec.name}: ${(err as Error).message}`);
        continue;
      } finally {
        cancel();
      }
      let pod: PodInterface;
      try {
        pod = pool.acquire();
      } catch (err) {
        this.logger.warn('prewarm acquire failed', { pod: spec.name, error: (err as Error).message });
        continue;
      }
      const [pingCtx, pingCancel] = ctx.withTimeout(5000);
      try {
        await pod.call(pingCtx, 'ping');
        const replicas = spec.scaling && spec.scaling.minReplicas > 0 ? spec.scaling.minReplicas : 1;
        this.logger.info('pod pool prewarmed', { pod: spec.name, replicas });
      } catch (err) {
        this.logger.warn('prewarm ping failed', { pod: spec.name, error: (err as Error).message });
      } finally {
        pingCancel();
      }
    }
    if (firstErr) throw firstErr;
  }
}

