import type { Context } from '@/common/context';
import type { Logger } from '@/common/logger';
import { PodPoolSize, PodSpawnsTotal } from '@/metrics/metrics';
import type { PodSpec } from '@/registry/manifest';
import {
  Pod,
  PodState,
  type InterPodCallHandler,
  type InterPodCallHandlerWithContract,
  type PodInterface,
  type PodStatus,
  type ProgressListener,
} from '@/supervisor/pod';
import { RuntimePod, RuntimeRegistry } from '@/supervisor/runtime-adapter';

/** Factory used to create one replica; tests replace it with a fake. */
export type PodFactory = (name: string, spec: PodSpec, logger: Logger, runtime: RuntimeRegistry) => Promise<PodInterface>;

export const defaultPodFactory: PodFactory = (name, spec, logger, runtime) => {
  if (spec.runtimeBackend && spec.runtimeBackend !== 'subprocess') {
    return RuntimePod.create(name, spec, runtime.getRuntime(spec), logger);
  }
  return Pod.create(name, spec, logger);
};

/** Replicas of one pod with round-robin selection and optional auto-scaling (Go: PodPool). */
export class PodPool {
  private pods: PodInterface[] = [];
  private next = 0;
  readonly minSize: number;
  readonly maxSize: number;
  private interPodHandler?: InterPodCallHandler;
  private interPodHandlerWithContract?: InterPodCallHandlerWithContract;
  private pendingCount = 0;
  private autoScalerTimer?: NodeJS.Timeout;
  private stopped = false;
  readonly latencyTracker?: LatencyTracker;
  private readonly logger: Logger;
  private readonly runtime: RuntimeRegistry;

  constructor(
    readonly name: string,
    readonly spec: PodSpec,
    logger: Logger,
    runtime?: RuntimeRegistry,
    private readonly factory: PodFactory = defaultPodFactory,
  ) {
    let minSize = 1;
    let maxSize = 1;
    if (spec.scaling) {
      if (spec.scaling.minReplicas > 0) minSize = spec.scaling.minReplicas;
      if (spec.scaling.maxReplicas > 0) maxSize = spec.scaling.maxReplicas;
      if (maxSize < minSize) maxSize = minSize;
    }
    this.minSize = minSize;
    this.maxSize = maxSize;
    this.logger = logger.with({ pool: name });
    this.runtime = runtime ?? new RuntimeRegistry(logger);
    if (spec.scaling?.latency) {
      const windowSize = spec.scaling.latency.windowSize && spec.scaling.latency.windowSize > 0 ? spec.scaling.latency.windowSize : 100;
      this.latencyTracker = new LatencyTracker(windowSize);
    }
  }

  /** Spawns minReplicas pods; on failure stops the ones already started. */
  async start(ctx: Context): Promise<void> {
    for (let i = 0; i < this.minSize; i++) {
      let pod: PodInterface;
      try {
        pod = await this.spawnPod(i);
      } catch (err) {
        for (const p of this.pods) await p.stop(ctx).catch(() => undefined);
        this.pods = [];
        throw new Error(`spawn replica ${i}: ${(err as Error).message}`, { cause: err });
      }
      this.pods.push(pod);
    }
    this.logger.info('pod pool started', { replicas: this.pods.length });
    if (this.spec.scaling && this.spec.scaling.targetPending > 0) this.startAutoScaler(ctx);
  }

  private async spawnPod(replicaId: number): Promise<PodInterface> {
    const specCopy: PodSpec = { ...this.spec, env: { ...this.spec.env, POD_REPLICA_ID: `${this.name}-${replicaId}` } };
    const pod = await this.factory(this.name, specCopy, this.logger, this.runtime);
    PodSpawnsTotal.labels(this.name).inc();
    PodPoolSize.labels(this.name).set(this.pods.length + 1);
    if (this.interPodHandlerWithContract) pod.setInterPodHandlerWithContract(this.interPodHandlerWithContract);
    else if (this.interPodHandler) pod.setInterPodHandler(this.interPodHandler);
    return pod;
  }

  /** Round-robin over running pods. */
  acquire(): PodInterface {
    if (this.pods.length === 0) throw new Error(`pool ${this.name} has no pods`);
    this.next++;
    let idx = this.next % this.pods.length;
    for (let i = 0; i < this.pods.length; i++) {
      const pod = this.pods[idx];
      if (pod.getState() === PodState.Running) return pod;
      idx = (idx + 1) % this.pods.length;
    }
    throw new Error(`pool ${this.name} has no healthy pods`);
  }

  acquireWithTracking(): [PodInterface, () => void] {
    const pod = this.acquire();
    this.pendingCount++;
    return [pod, () => void this.pendingCount--];
  }

  acquireWithLatencyTracking(): [PodInterface, (latencyMs: number) => void] {
    const pod = this.acquire();
    this.pendingCount++;
    return [
      pod,
      (latencyMs: number) => {
        this.pendingCount--;
        this.latencyTracker?.record(latencyMs);
      },
    ];
  }

  recordLatency(latencyMs: number): void {
    this.latencyTracker?.record(latencyMs);
  }

  getLatencyPercentiles(): [number, number, number] {
    return this.latencyTracker ? this.latencyTracker.percentiles() : [0, 0, 0];
  }

  size(): number {
    return this.pods.length;
  }

  healthyCount(): number {
    return this.pods.filter((p) => p.getState() === PodState.Running).length;
  }

  getPendingCount(): number {
    return this.pendingCount;
  }

  async scaleUp(_ctx: Context): Promise<void> {
    if (this.pods.length >= this.maxSize) throw new Error(`pool ${this.name} at max size ${this.maxSize}`);
    let pod: PodInterface;
    try {
      pod = await this.spawnPod(this.pods.length);
    } catch (err) {
      throw new Error(`spawn new replica: ${(err as Error).message}`, { cause: err });
    }
    this.pods.push(pod);
    this.logger.info('scaled up', { replicas: this.pods.length });
  }

  async scaleDown(ctx: Context): Promise<void> {
    if (this.pods.length <= this.minSize) throw new Error(`pool ${this.name} at min size ${this.minSize}`);
    const pod = this.pods.pop()!;
    void pod.stop(ctx).catch((err: Error) => this.logger.warn('error stopping scaled-down pod', { error: err.message }));
    this.logger.info('scaled down', { replicas: this.pods.length });
  }

  async shutdown(ctx: Context): Promise<void> {
    this.stopped = true;
    if (this.autoScalerTimer) clearInterval(this.autoScalerTimer);
    const pods = this.pods;
    this.pods = [];
    let firstErr: unknown;
    for (const pod of pods) {
      try {
        await pod.stop(ctx);
      } catch (err) {
        firstErr ??= err;
      }
    }
    this.logger.info('pod pool shut down');
    if (firstErr) throw firstErr;
  }

  setInterPodHandler(h: InterPodCallHandler): void {
    this.interPodHandler = h;
    for (const pod of this.pods) pod.setInterPodHandler(h);
  }

  setInterPodHandlerWithContract(h: InterPodCallHandlerWithContract): void {
    this.interPodHandlerWithContract = h;
    for (const pod of this.pods) pod.setInterPodHandlerWithContract(h);
  }

  /** Merged progress of the pods present now. */
  subscribeProgress(listener: ProgressListener): () => void {
    const cancels = this.pods.map((p) => p.subscribeProgress(listener));
    return () => cancels.forEach((c) => c());
  }

  status(): PodStatus[] {
    return this.pods.map((p) => p.status());
  }

  private startAutoScaler(ctx: Context): void {
    const scaling = this.spec.scaling;
    if (!scaling) return;
    const latency = scaling.latency;
    const hasLatencyConfig = !!latency && ((latency.targetP50 ?? 0) > 0 || (latency.targetP95 ?? 0) > 0 || (latency.targetP99 ?? 0) > 0);
    const hasPendingConfig = scaling.targetPending > 0;
    if (!hasLatencyConfig && !hasPendingConfig) return;
    const targetPending = scaling.targetPending;
    const scaleDownDelay = scaling.scaleDownDelay > 0 ? scaling.scaleDownDelay : 5 * 60_000;
    let scaleUpViolations = 0;
    let scaleDownGoodReadings = 0;
    const scaleUpThreshold = latency?.scaleUpThreshold && latency.scaleUpThreshold > 0 ? latency.scaleUpThreshold : 3;
    const scaleDownThreshold = latency?.scaleDownThreshold && latency.scaleDownThreshold > 0 ? latency.scaleDownThreshold : 10;
    let lastScaleDown = 0;
    let busy = false;

    const tick = async () => {
      if (ctx.done() || this.stopped) {
        clearInterval(this.autoScalerTimer);
        return;
      }
      if (busy) return;
      busy = true;
      try {
        const pending = this.pendingCount;
        const currentSize = this.size();
        let shouldScaleUp = false;
        let shouldScaleDown = true;
        if (hasPendingConfig) {
          if (pending > targetPending * currentSize) shouldScaleUp = true;
          if (pending >= Math.trunc((targetPending * currentSize) / 2)) shouldScaleDown = false;
        }
        if (hasLatencyConfig && this.latencyTracker) {
          const [p50, p95, p99] = this.latencyTracker.percentiles();
          let violated = false;
          if ((latency!.targetP50 ?? 0) > 0 && p50 > latency!.targetP50!) violated = true;
          if ((latency!.targetP95 ?? 0) > 0 && p95 > latency!.targetP95!) violated = true;
          if ((latency!.targetP99 ?? 0) > 0 && p99 > latency!.targetP99!) violated = true;
          if (violated) {
            scaleUpViolations++;
            scaleDownGoodReadings = 0;
            if (scaleUpViolations >= scaleUpThreshold) shouldScaleUp = true;
          } else {
            scaleUpViolations = 0;
            scaleDownGoodReadings++;
            if (scaleDownGoodReadings < scaleDownThreshold) shouldScaleDown = false;
          }
          this.logger.debug('latency auto-scaler check', {
            p50,
            p95,
            p99,
            violations: scaleUpViolations,
            goodReadings: scaleDownGoodReadings,
          });
        }
        if (shouldScaleUp && currentSize < this.maxSize) {
          try {
            await this.scaleUp(ctx);
            scaleUpViolations = 0;
          } catch (err) {
            this.logger.debug('auto-scale up failed', { error: (err as Error).message });
          }
          return;
        }
        if (shouldScaleDown && currentSize > this.minSize && Date.now() - lastScaleDown > scaleDownDelay) {
          try {
            await this.scaleDown(ctx);
            lastScaleDown = Date.now();
            scaleDownGoodReadings = 0;
          } catch (err) {
            this.logger.debug('auto-scale down failed', { error: (err as Error).message });
          }
        }
      } finally {
        busy = false;
      }
    };
    this.autoScalerTimer = setInterval(() => void tick(), PodPool.autoScaleInterval);
    this.autoScalerTimer.unref();
  }

  /** Auto-scaler tick (5 s in Go); tests lower it. */
  static autoScaleInterval = 5000;
}

/** Ring buffer of call latencies with nearest-rank percentiles (Go: LatencyTracker). */
export class LatencyTracker {
  private readonly latencies: number[];
  private idx = 0;
  private count = 0;
  readonly windowSize: number;

  constructor(windowSize: number) {
    this.windowSize = windowSize > 0 ? windowSize : 100;
    this.latencies = new Array<number>(this.windowSize).fill(0);
  }

  record(latencyMs: number): void {
    this.latencies[this.idx] = latencyMs;
    this.idx = (this.idx + 1) % this.windowSize;
    if (this.count < this.windowSize) this.count++;
  }

  percentiles(): [number, number, number] {
    if (this.count === 0) return [0, 0, 0];
    const sorted = this.latencies.slice(0, this.count).sort((a, b) => a - b);
    const p50 = sorted[Math.trunc((this.count * 50) / 100)];
    const p95 = sorted[Math.trunc((this.count * 95) / 100)];
    let p99Idx = Math.trunc((this.count * 99) / 100);
    if (p99Idx >= this.count) p99Idx = this.count - 1;
    return [p50, p95, sorted[p99Idx]];
  }

  getCount(): number {
    return this.count;
  }
}
