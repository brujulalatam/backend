import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signalError, wrapError } from '@/common/errors';
import { ZERO_TIME_RFC3339, formatRfc3339 } from '@/common/format';
import { BufferWriter, MultiWriter, type Writer } from '@/common/writer';
import {
  BackendType,
  InstanceStatus,
  type ExecOptions,
  type ExecResult,
  type InstanceInfo,
  type InstanceSpec,
  type RuntimeBackend,
} from '@/runtime/backend';

interface SandboxInstance {
  id: string;
  name: string;
  spec: InstanceSpec;
  child?: ChildProcess;
  /** Resolves when the started process exits. */
  exited?: Promise<void>;
  status: InstanceStatus;
  createdAt: Date;
  startedAt?: Date;
  exitCode: number;
  workDir: string;
}

let lastId = 0n;

/** `time.Now().UnixNano()` concatenated with the PID, strictly increasing within the process. */
function generateId(): string {
  const now = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n);
  lastId = now > lastId ? now : lastId + 1n;
  return `${lastId}${process.pid}`;
}

function notFound(id: string): Error {
  return new Error(`instance ${JSON.stringify(id)} not found`);
}

/** Go's `ExitError.Error()` for a process killed by a signal. */
function signalDescription(signal: NodeJS.Signals): string {
  switch (signal) {
    case 'SIGKILL':
      return 'killed';
    case 'SIGTERM':
      return 'terminated';
    case 'SIGINT':
      return 'interrupt';
    case 'SIGHUP':
      return 'hangup';
    default:
      return signal;
  }
}

/** The environment for a child: the current one, then the instance's, then `KEY=value` extras. */
function buildEnv(specEnv: Record<string, string> | undefined, extra: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...specEnv };
  for (const entry of extra) {
    const eq = entry.indexOf('=');
    if (eq > 0) {
      env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  }
  return env;
}

function forward(stream: NodeJS.ReadableStream | null | undefined, writer: Writer): void {
  stream?.on('data', (chunk: Buffer) => writer.write(chunk));
}

/**
 * `RuntimeBackend` that runs plain host processes (one per instance, in its own process group on
 * Unix). Lightweight fallback that needs neither Docker nor a VM; always available.
 */
export class SandboxBackend implements RuntimeBackend {
  private readonly instances = new Map<string, SandboxInstance>();
  private readonly workDir: string;

  constructor(workDir = '') {
    this.workDir = workDir === '' ? tmpdir() : workDir;
  }

  name(): string {
    return 'sandbox';
  }

  type(): BackendType {
    return BackendType.Sandbox;
  }

  available(): Promise<boolean> {
    return Promise.resolve(true);
  }

  create(spec: InstanceSpec, _signal?: AbortSignal): Promise<string> {
    const id = generateId();
    const name = spec.name || `sandbox-${id.slice(0, 8)}`;

    const instanceDir = join(this.workDir, 'sandbox-instances', id);
    try {
      mkdirSync(instanceDir, { recursive: true, mode: 0o755 });
    } catch (err) {
      return Promise.reject(wrapError('failed to create instance directory', err));
    }

    this.instances.set(id, {
      id,
      name,
      spec,
      status: InstanceStatus.Created,
      createdAt: new Date(),
      exitCode: 0,
      workDir: instanceDir,
    });
    return Promise.resolve(id);
  }

  async start(id: string, signal?: AbortSignal): Promise<void> {
    const instance = this.instances.get(id);
    if (!instance) {
      throw notFound(id);
    }
    if (instance.status === InstanceStatus.Running) {
      return;
    }

    const spec = instance.spec;
    const [file, ...args] = spec.command && spec.command.length > 0 ? spec.command : ['sleep', 'infinity'];

    const child = spawn(file as string, args, {
      cwd: spec.workdir || instance.workDir,
      env: buildEnv(spec.env),
      // Own process group for isolation (Go's Setpgid); Windows has no process groups.
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      signal,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });

    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } catch (err) {
      throw wrapError('failed to start process', err);
    }
    // Errors after a successful spawn (e.g. an aborted signal) surface through 'exit'.
    child.on('error', () => undefined);

    instance.child = child;
    instance.status = InstanceStatus.Running;
    instance.startedAt = new Date();
    instance.exited = new Promise<void>((resolve) => {
      child.once('exit', (code) => {
        const current = this.instances.get(id);
        if (current) {
          current.status = InstanceStatus.Stopped;
          current.exitCode = code ?? -1;
        }
        resolve();
      });
    });
  }

  /** Sends SIGTERM, then SIGKILL after `timeout` seconds (Go's `Stop(ctx, id, timeout int)`). */
  async stop(id: string, timeout: number, signal?: AbortSignal): Promise<void> {
    const instance = this.instances.get(id);
    if (!instance) {
      throw notFound(id);
    }
    const child = instance.child;
    if (instance.status !== InstanceStatus.Running || !child || !instance.exited) {
      return;
    }

    if (!child.kill('SIGTERM')) {
      // The process might already be dead.
      return;
    }

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = await new Promise<'exited' | 'timeout' | 'aborted'>((resolve) => {
      void instance.exited?.then(() => resolve('exited'));
      timer = setTimeout(() => resolve('timeout'), timeout * 1000);
      if (signal) {
        onAbort = () => resolve('aborted');
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });
    clearTimeout(timer);
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }

    if (outcome === 'timeout') {
      child.kill('SIGKILL');
    } else if (outcome === 'aborted') {
      child.kill('SIGKILL');
      throw signalError(signal as AbortSignal);
    }
  }

  remove(id: string, _signal?: AbortSignal): Promise<void> {
    const instance = this.instances.get(id);
    if (!instance) {
      return Promise.reject(notFound(id));
    }
    if (instance.status === InstanceStatus.Running && instance.child) {
      instance.child.kill('SIGKILL');
    }
    if (instance.workDir !== '') {
      rmSync(instance.workDir, { recursive: true, force: true });
    }
    this.instances.delete(id);
    return Promise.resolve();
  }

  inspect(id: string, _signal?: AbortSignal): Promise<InstanceInfo> {
    const instance = this.instances.get(id);
    if (!instance) {
      return Promise.reject(notFound(id));
    }

    const child = instance.child;
    if (instance.status === InstanceStatus.Running && child && (child.exitCode !== null || child.signalCode !== null)) {
      instance.status = InstanceStatus.Stopped;
    }

    return Promise.resolve({
      id: instance.id,
      name: instance.name,
      status: instance.status,
      startedAt: instance.startedAt ? formatRfc3339(instance.startedAt) : ZERO_TIME_RFC3339,
      labels: { ...instance.spec.labels },
    });
  }

  private lookup(id: string): SandboxInstance {
    const instance = this.instances.get(id);
    if (!instance) {
      throw notFound(id);
    }
    return instance;
  }

  private spawnExec(
    instance: SandboxInstance,
    cmd: string[],
    opts: ExecOptions,
    signal: AbortSignal | undefined,
    stdio: StdioOptions,
  ): ChildProcess {
    const [file, ...args] = cmd;
    return spawn(file as string, args, {
      cwd: opts.workingDir || instance.spec.workdir || instance.workDir,
      env: buildEnv(instance.spec.env, opts.env),
      stdio,
      signal,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
  }

  /** Runs the child to completion: resolves with the exit code or signal, rejects on spawn errors. */
  private wait(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return new Promise((resolve, reject) => {
      let spawned = false;
      child.once('spawn', () => {
        spawned = true;
      });
      child.once('error', (err) => {
        if (!spawned) {
          reject(err);
        }
      });
      child.once('close', (code, sig) => resolve({ code, signal: sig }));
    });
  }

  async exec(id: string, cmd: string[], opts: ExecOptions = {}, signal?: AbortSignal): Promise<ExecResult> {
    const instance = this.lookup(id);

    const stdout = new BufferWriter();
    const stderr = new BufferWriter();
    const outWriter: Writer = opts.stdout ? new MultiWriter(stdout, opts.stdout) : stdout;
    const errWriter: Writer = opts.stderr ? new MultiWriter(stderr, opts.stderr) : stderr;

    const child = this.spawnExec(instance, cmd, opts, signal, [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe']);
    forward(child.stdout, outWriter);
    forward(child.stderr, errWriter);
    if (opts.stdin && child.stdin) {
      opts.stdin.pipe(child.stdin);
    }

    let result: { code: number | null; signal: NodeJS.Signals | null };
    try {
      result = await this.wait(child);
    } catch (err) {
      throw wrapError('exec failed', err);
    }
    if (signal?.aborted) {
      throw signalError(signal);
    }

    return {
      exitCode: result.code ?? -1,
      stdout: stdout.toString(),
      stderr: stderr.toString(),
    };
  }

  async execInteractive(id: string, cmd: string[], opts: ExecOptions = {}, signal?: AbortSignal): Promise<void> {
    const instance = this.lookup(id);

    const child = this.spawnExec(instance, cmd, opts, signal, [
      opts.stdin ? 'pipe' : 'ignore',
      opts.stdout ? 'pipe' : 'ignore',
      opts.stderr ? 'pipe' : 'ignore',
    ]);
    if (opts.stdout) {
      forward(child.stdout, opts.stdout);
    }
    if (opts.stderr) {
      forward(child.stderr, opts.stderr);
    }
    if (opts.stdin && child.stdin) {
      opts.stdin.pipe(child.stdin);
    }

    const result = await this.wait(child);
    if (signal?.aborted) {
      throw signalError(signal);
    }
    if (result.signal) {
      throw new Error(`signal: ${signalDescription(result.signal)}`);
    }
    if (result.code !== 0) {
      throw new Error(`exit status ${result.code}`);
    }
  }

  /** No-op: the sandbox does not use images. */
  pullImage(_name: string, _signal?: AbortSignal): Promise<void> {
    return Promise.resolve();
  }

  /** Always true: the sandbox does not use images. */
  hasImage(_name: string, _signal?: AbortSignal): Promise<boolean> {
    return Promise.resolve(true);
  }

  close(): Promise<void> {
    for (const [id, instance] of this.instances) {
      if (instance.status === InstanceStatus.Running && instance.child) {
        instance.child.kill('SIGKILL');
      }
      if (instance.workDir !== '') {
        rmSync(instance.workDir, { recursive: true, force: true });
      }
      this.instances.delete(id);
    }
    return Promise.resolve();
  }

  /** All instances. */
  list(): InstanceInfo[] {
    return [...this.instances.values()].map((inst) => ({
      id: inst.id,
      name: inst.name,
      status: inst.status,
      startedAt: inst.startedAt ? formatRfc3339(inst.startedAt) : ZERO_TIME_RFC3339,
    }));
  }
}

/** `NewSandboxBackend`: `workDir` defaults to the OS temp directory. */
export function newSandboxBackend(workDir = ''): SandboxBackend {
  return new SandboxBackend(workDir);
}
