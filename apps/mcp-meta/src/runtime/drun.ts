import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { Context } from '@/common/context';
import type { Logger } from '@/common/logger';
import { StdioPeer, readLines } from '@/supervisor/pod';
import { InstanceState, asRuntimeError, unixNano, type Instance, type InstanceSpec, type InstanceStatus, type InterPodHandler, type Runtime } from '@/runtime/runtime';

const execFileAsync = promisify(execFile);

/** Container specification handed to a backend (Go: drun runtime.InstanceSpec). */
export interface ContainerSpec {
  name: string;
  image: string;
  command: string[];
  workdir: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  resources: { cpuCores: number; memoryMB: number };
}

/**
 * The subset of drun's RuntimeBackend that mcp-meta uses. The Go server linked drun's library in-process; the
 * TypeScript port drives a Docker-compatible CLI instead (see CliContainerBackend).
 */
export interface ContainerBackend {
  name(): string;
  available(): Promise<boolean>;
  create(ctx: Context, spec: ContainerSpec): Promise<string>;
  start(ctx: Context, id: string): Promise<void>;
  /** Runs cmd inside the container with stdin/stdout piped and stderr inherited. */
  execInteractive(id: string, cmd: string[]): ChildProcess;
  stop(ctx: Context, id: string, timeoutSeconds: number): Promise<void>;
  remove(ctx: Context, id: string): Promise<void>;
  close(): Promise<void>;
}

/** Docker (or Podman) through its CLI. The binary comes from MCP_META_CONTAINER_BIN (default "docker"). */
export class CliContainerBackend implements ContainerBackend {
  constructor(
    private readonly backendName: string,
    private readonly bin: string,
  ) {}

  name(): string {
    return this.backendName;
  }

  async available(): Promise<boolean> {
    try {
      await execFileAsync(this.bin, ['info', '--format', '{{.ServerVersion}}'], { timeout: 5000, windowsHide: true });
      return true;
    } catch {
      return false;
    }
  }

  private async run(ctx: Context, args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync(this.bin, args, { signal: ctx.signal, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      return stdout.trim();
    } catch (err) {
      const e = err as { stderr?: string; message: string };
      throw new Error((e.stderr && e.stderr.trim()) || e.message, { cause: err });
    }
  }

  async create(ctx: Context, spec: ContainerSpec): Promise<string> {
    const args = ['create', '--name', spec.name];
    for (const [k, v] of Object.entries(spec.labels)) args.push('--label', `${k}=${v}`);
    for (const [k, v] of Object.entries(spec.env)) args.push('-e', `${k}=${v}`);
    if (spec.workdir) args.push('-w', spec.workdir);
    if (spec.resources.cpuCores > 0) args.push('--cpus', String(spec.resources.cpuCores));
    if (spec.resources.memoryMB > 0) args.push('--memory', `${spec.resources.memoryMB}m`);
    args.push(spec.image, ...spec.command);
    return this.run(ctx, args);
  }

  async start(ctx: Context, id: string): Promise<void> {
    await this.run(ctx, ['start', id]);
  }

  execInteractive(id: string, cmd: string[]): ChildProcess {
    return spawn(this.bin, ['exec', '-i', id, ...cmd], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  }

  async stop(ctx: Context, id: string, timeoutSeconds: number): Promise<void> {
    await this.run(ctx, ['stop', '-t', String(timeoutSeconds), id]);
  }

  async remove(ctx: Context, id: string): Promise<void> {
    await this.run(ctx, ['rm', '-f', id]);
  }

  async close(): Promise<void> {
    // The CLI keeps no connection open.
  }
}

/** Runs pods inside containers: create with `sleep infinity`, start, exec the pod command (Go: DrunRuntime). */
export class DrunRuntime implements Runtime {
  private readonly instances = new Map<string, DrunInstance>();

  constructor(
    private readonly backend: ContainerBackend,
    private readonly logger: Logger,
  ) {}

  name(): string {
    return 'drun:' + this.backend.name();
  }

  async spawn(ctx: Context, spec: InstanceSpec): Promise<Instance> {
    if (!spec.podSpec) throw new Error('PodSpec is required');
    const backendName = this.backend.name();
    const needsImage = backendName !== 'sandbox';
    const image = spec.image || spec.podSpec.image || '';
    if (needsImage && image === '') throw new Error(`pod ${spec.name}: image is required for ${backendName} runtime`);
    const env: Record<string, string> = { ...spec.podSpec.env, ...(spec.env ?? {}) };
    if (spec.replicaId) env.POD_REPLICA_ID = spec.replicaId;
    const containerSpec: ContainerSpec = {
      name: `${spec.name}-${unixNano()}`,
      image,
      command: ['sleep', 'infinity'],
      workdir: spec.podSpec.workdir,
      env,
      labels: { 'mcp-meta.pod': spec.name },
      resources: { cpuCores: spec.resources.cpuCores, memoryMB: spec.resources.memoryMB },
    };
    const inst = new DrunInstance(containerSpec.name, spec, this.backend, this.logger.with({ instance: spec.name, runtime: backendName }));
    let containerId: string;
    try {
      containerId = await this.backend.create(ctx, containerSpec);
    } catch (err) {
      throw new Error(`create container: ${(err as Error).message}`, { cause: err });
    }
    inst.containerId = containerId;
    try {
      await this.backend.start(ctx, containerId);
    } catch (err) {
      await this.backend.remove(ctx, containerId);
      throw new Error(`start container: ${(err as Error).message}`, { cause: err });
    }
    try {
      inst.startCommunication();
    } catch (err) {
      await this.backend.stop(ctx, containerId, 5).catch(() => undefined);
      await this.backend.remove(ctx, containerId).catch(() => undefined);
      throw new Error(`start communication: ${(err as Error).message}`, { cause: err });
    }
    this.instances.set(inst.id(), inst);
    return inst;
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.instances.values()].map(async (inst) => {
        const [ctx, cancel] = Context.background().withTimeout(10_000);
        try {
          await inst.stop(ctx);
        } catch {
          // Best effort.
        } finally {
          cancel();
        }
      }),
    );
    await this.backend.close();
  }
}

export class DrunInstance implements Instance {
  containerId = '';
  private state = InstanceState.Starting;
  private readonly startedAt = new Date();
  private callCount = 0;
  private lastError = '';
  private peer?: StdioPeer;
  private exec?: ChildProcess;
  private handler?: InterPodHandler;
  private healthTimer?: NodeJS.Timeout;
  private resolveDone!: () => void;
  private readonly done = new Promise<void>((resolve) => (this.resolveDone = resolve));
  private finished = false;
  private stopPromise?: Promise<void>;

  constructor(
    private readonly instanceId: string,
    private readonly spec: InstanceSpec,
    private readonly backend: ContainerBackend,
    private readonly logger: Logger,
  ) {}

  startCommunication(): void {
    const podSpec = this.spec.podSpec!;
    const cmd = podSpec.command.length > 0 ? podSpec.command : ['/bin/sh', '-c', 'cat'];
    const child = this.backend.execInteractive(this.containerId, cmd);
    this.exec = child;
    const peer = new StdioPeer(this.spec.name, child.stdin!, this.logger, { noun: 'instance', interPodErrorMode: 'runtime-only' });
    peer.onSent = () => {
      this.callCount++;
    };
    if (this.handler) peer.setInterPodHandlerWithContract(this.handler);
    this.peer = peer;
    readLines(
      child.stdout!,
      podSpec.maxResponseSize && podSpec.maxResponseSize > 0 ? podSpec.maxResponseSize + 1024 : 1024 * 1024,
      (line) => peer.handleLine(line),
      (err) => {
        if (this.state === InstanceState.Running) this.logger.error('stdout read error', { error: err.message });
      },
    );
    child.on('error', (err) => this.onExecEnd(err.message));
    child.once('close', (code, signal) => {
      const failure = signal ? `signal: ${signal}` : code !== 0 && code !== null ? `exit status ${code}` : undefined;
      this.onExecEnd(failure);
    });
    this.state = InstanceState.Running;
    this.logger.info('instance started', { container_id: this.containerId });
    if (podSpec.healthCheck?.enabled) {
      const interval = podSpec.healthCheck.interval > 0 ? podSpec.healthCheck.interval : 30_000;
      this.healthTimer = setInterval(() => void this.performHealthCheck(), interval);
      this.healthTimer.unref();
    }
  }

  private onExecEnd(failure: string | undefined): void {
    if (this.finished) return;
    if (failure) {
      this.logger.error('exec interactive failed', { error: failure });
      this.lastError = failure;
      if (this.state !== InstanceState.Stopping) this.state = InstanceState.Crashed;
    }
    this.finished = true;
    this.peer?.close();
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.resolveDone();
  }

  private async performHealthCheck(): Promise<void> {
    if (this.state !== InstanceState.Running) return;
    const [ctx, cancel] = Context.background().withTimeout(5000);
    try {
      const result = await this.call(ctx, 'ping');
      this.logger.debug('health check passed', { status: (result as Record<string, unknown> | null)?.status });
    } catch (err) {
      this.logger.warn('health check failed', { error: (err as Error).message });
    } finally {
      cancel();
    }
  }

  id(): string {
    return this.instanceId;
  }

  name(): string {
    return this.spec.name;
  }

  async call(ctx: Context, method: string, params?: unknown): Promise<unknown> {
    if (this.state !== InstanceState.Running || !this.peer) {
      throw new Error(`instance ${this.spec.name} is not running (state: ${this.state})`);
    }
    const died = `instance ${this.spec.name} died while waiting for response`;
    if (this.finished) throw new Error(died);
    try {
      return await this.peer.call(ctx, method, params, died);
    } catch (err) {
      throw asRuntimeError(err);
    }
  }

  stop(ctx: Context): Promise<void> {
    if (!this.stopPromise) this.stopPromise = this.doStop(ctx);
    return this.stopPromise;
  }

  private async doStop(ctx: Context): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    // As in Go, the state flips to stopping before the shutdown call (which therefore is refused and only logged).
    this.state = InstanceState.Stopping;
    const shutdownTimeout = this.spec.podSpec && this.spec.podSpec.shutdownTimeout > 0 ? this.spec.podSpec.shutdownTimeout : 5000;
    const [shutdownCtx, cancel] = ctx.withTimeout(shutdownTimeout);
    try {
      try {
        await this.call(shutdownCtx, 'shutdown');
      } catch (err) {
        this.logger.warn('shutdown request failed', { error: (err as Error).message });
      }
      const outcome = await Promise.race([this.done.then(() => 'done' as const), shutdownCtx.whenDone().then(() => 'timeout' as const)]);
      if (outcome === 'done') this.logger.info('instance stopped gracefully');
      else this.logger.warn('shutdown timeout, stopping container');
    } finally {
      cancel();
    }
    const [cleanupCtx, cleanupCancel] = Context.background().withTimeout(10_000);
    try {
      try {
        await this.backend.stop(cleanupCtx, this.containerId, Math.trunc(shutdownTimeout / 1000));
      } catch (err) {
        this.logger.warn('stop container failed', { error: (err as Error).message });
      }
      try {
        await this.backend.remove(cleanupCtx, this.containerId);
      } catch (err) {
        this.logger.warn('remove container failed', { error: (err as Error).message });
      }
    } finally {
      cleanupCancel();
    }
    this.state = InstanceState.Stopped;
    this.exec?.stdin?.end();
    this.exec?.stdout?.destroy();
  }

  status(): InstanceStatus {
    return {
      id: this.instanceId,
      name: this.spec.name,
      state: this.state,
      pid: 0,
      address: this.containerId,
      startedAt: this.startedAt,
      callCount: this.callCount,
      lastError: this.lastError,
    };
  }

  setInterPodHandler(handler: InterPodHandler): void {
    this.handler = handler;
    this.peer?.setInterPodHandlerWithContract(handler);
  }
}
