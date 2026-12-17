import { Context } from '@/common/context';
import type { Logger } from '@/common/logger';
import type { PodSpec } from '@/registry/manifest';
import { parseResourceLimits, type Instance, type Runtime } from '@/runtime/runtime';
import { SubprocessRuntime } from '@/runtime/subprocess';
import {
  PodState,
  type InterPodCallHandler,
  type InterPodCallHandlerWithContract,
  type PodInterface,
  type PodStatus,
  type ProgressListener,
} from '@/supervisor/pod';

/** Wraps a runtime Instance so pools can use it like a subprocess pod (Go: RuntimePod). */
export class RuntimePod implements PodInterface {
  private state = PodState.Running;
  private callCount = 0;
  private lastError = '';

  private constructor(
    readonly name: string,
    private readonly instance: Instance,
  ) {}

  static async create(name: string, spec: PodSpec, rt: Runtime, logger: Logger): Promise<RuntimePod> {
    const [ctx, cancel] = Context.background().withTimeout(spec.startupTimeout);
    try {
      const instance = await rt.spawn(ctx, {
        name,
        podSpec: spec,
        image: spec.image,
        resources: parseResourceLimits(spec.resources),
        env: spec.env,
      });
      const pod = new RuntimePod(name, instance);
      logger.with({ pod: name, runtime: rt.name() }).info('runtime pod started', { instance_id: instance.id() });
      return pod;
    } finally {
      cancel();
    }
  }

  async call(ctx: Context, method: string, params?: unknown): Promise<unknown> {
    if (this.getState() !== PodState.Running) {
      throw new Error(`pod ${this.name} is not running (state: ${this.getState()})`);
    }
    this.callCount++;
    return this.instance.call(ctx, method, params);
  }

  async stop(ctx: Context): Promise<void> {
    this.state = PodState.Stopping;
    try {
      await this.instance.stop(ctx);
    } catch (err) {
      this.state = PodState.Crashed;
      this.lastError = (err as Error).message;
      throw err;
    }
    this.state = PodState.Stopped;
  }

  status(): PodStatus {
    const s = this.instance.status();
    return {
      name: this.name,
      pid: s.pid,
      state: this.getState(),
      startedAt: s.startedAt,
      callCount: this.callCount,
      lastError: s.lastError !== '' ? s.lastError : this.lastError,
    };
  }

  setInterPodHandler(handler: InterPodCallHandler): void {
    this.instance.setInterPodHandler((ctx, sourcePod, targetTool, args) => handler(ctx, sourcePod, targetTool, args));
  }

  setInterPodHandlerWithContract(handler: InterPodCallHandlerWithContract): void {
    this.instance.setInterPodHandler((ctx, sourcePod, targetTool, args, contract) =>
      handler(ctx, sourcePod, targetTool, args, contract ? { id: contract.id, version: contract.version, schema_hash: contract.schema_hash } : undefined),
    );
  }

  /** Runtime pods emit no progress events. */
  subscribeProgress(_listener: ProgressListener): () => void {
    return () => undefined;
  }

  getState(): PodState {
    return this.state;
  }
}

/** Maps spec.runtimeBackend to a runtime; unknown backends fall back to the subprocess runtime. */
export class RuntimeRegistry {
  private readonly subprocess: Runtime;
  private readonly drun = new Map<string, Runtime>();

  constructor(logger: Logger) {
    this.subprocess = new SubprocessRuntime(logger);
  }

  registerDrunBackend(backendType: string, rt: Runtime): void {
    this.drun.set(backendType, rt);
  }

  hasBackend(backendType: string): boolean {
    return this.drun.has(backendType);
  }

  getRuntime(spec: PodSpec): Runtime {
    if (!spec.runtimeBackend || spec.runtimeBackend === 'subprocess') return this.subprocess;
    return this.drun.get(spec.runtimeBackend) ?? this.subprocess;
  }

  async close(): Promise<void> {
    await this.subprocess.close();
    for (const rt of this.drun.values()) await rt.close();
  }
}
