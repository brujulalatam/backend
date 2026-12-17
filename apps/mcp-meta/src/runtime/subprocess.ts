import { Context } from '@/common/context';
import type { Logger } from '@/common/logger';
import { Pod, PodState } from '@/supervisor/pod';
import { InstanceState, asRuntimeError, unixNano, type Instance, type InstanceSpec, type InstanceStatus, type InterPodHandler, type Runtime } from '@/runtime/runtime';

/** Runs instances as local child processes speaking JSON-RPC over stdio (Go: runtime.SubprocessRuntime). */
export class SubprocessRuntime implements Runtime {
  private readonly instances = new Map<string, SubprocessInstance>();

  constructor(private readonly logger: Logger) {}

  name(): string {
    return 'subprocess';
  }

  async spawn(_ctx: Context, spec: InstanceSpec): Promise<Instance> {
    if (!spec.podSpec) throw new Error('PodSpec is required');
    if (spec.podSpec.command.length === 0) throw new Error(`pod ${spec.name}: empty command`);
    const extraEnv: Record<string, string> = { ...(spec.env ?? {}) };
    if (spec.replicaId) extraEnv.POD_REPLICA_ID = spec.replicaId;
    // Go's subprocess instance waits 5 s for the shutdown answer when the spec leaves shutdownTimeout unset.
    const podSpec = spec.podSpec.shutdownTimeout > 0 ? spec.podSpec : { ...spec.podSpec, shutdownTimeout: 5000 };
    const pod = await Pod.create(spec.name, podSpec, this.logger, { noun: 'instance', interPodErrorMode: 'all-as-pod-error' }, extraEnv);
    const inst = new SubprocessInstance(`${spec.name}-${unixNano()}`, pod);
    this.instances.set(inst.id(), inst);
    return inst;
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.instances.values()].map(async (inst) => {
        const [ctx, cancel] = Context.background().withTimeout(5000);
        try {
          await inst.stop(ctx);
        } catch {
          // Best effort.
        } finally {
          cancel();
        }
      }),
    );
    this.instances.clear();
  }
}

export class SubprocessInstance implements Instance {
  constructor(
    private readonly instanceId: string,
    private readonly pod: Pod,
  ) {}

  id(): string {
    return this.instanceId;
  }

  name(): string {
    return this.pod.name;
  }

  async call(ctx: Context, method: string, params?: unknown): Promise<unknown> {
    try {
      return await this.pod.call(ctx, method, params);
    } catch (err) {
      throw asRuntimeError(err);
    }
  }

  stop(ctx: Context): Promise<void> {
    return this.pod.stop(ctx);
  }

  status(): InstanceStatus {
    const s = this.pod.status();
    return {
      id: this.instanceId,
      name: s.name,
      state: s.state as unknown as InstanceState,
      pid: s.pid,
      address: '',
      startedAt: s.startedAt,
      callCount: s.callCount,
      lastError: s.lastError,
    };
  }

  setInterPodHandler(handler: InterPodHandler): void {
    this.pod.setInterPodHandlerWithContract(handler);
  }

  /** Exposed for tests. */
  state(): PodState {
    return this.pod.getState();
  }
}
