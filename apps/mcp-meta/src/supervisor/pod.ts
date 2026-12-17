import { podBaseEnv } from '@/supervisor/pod-env';
import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { Context } from '@/common/context';
import { Logger } from '@/common/logger';
import { JsonRpcError, type ContractExpectation, type ErrorObject } from '@/jsonrpc/jsonrpc';
import { RuntimeRpcError } from '@/runtime/runtime';
import type { PodSpec } from '@/registry/manifest';

export enum PodState {
  Starting = 'starting',
  Running = 'running',
  Stopping = 'stopping',
  Stopped = 'stopped',
  Crashed = 'crashed',
}

export interface PodStatus {
  name: string;
  pid: number;
  state: PodState;
  startedAt: Date;
  callCount: number;
  lastError: string;
}

export type InterPodCallHandler = (ctx: Context, sourcePod: string, targetTool: string, args: unknown) => Promise<unknown>;

export type InterPodCallHandlerWithContract = (
  ctx: Context,
  sourcePod: string,
  targetTool: string,
  args: unknown,
  contract: ContractExpectation | undefined,
) => Promise<unknown>;

export type ProgressListener = (event: unknown) => void;

/** Common surface of subprocess pods and runtime-backed pods (Go: PodInterface). */
export interface PodInterface {
  readonly name: string;
  call(ctx: Context, method: string, params?: unknown): Promise<unknown>;
  stop(ctx: Context): Promise<void>;
  status(): PodStatus;
  setInterPodHandler(handler: InterPodCallHandler): void;
  setInterPodHandlerWithContract(handler: InterPodCallHandlerWithContract): void;
  subscribeProgress(listener: ProgressListener): () => void;
  getState(): PodState;
}

let globalProgressHandler: ProgressListener | undefined;

/** Every pod forwards its progress notifications here (the supervisor's bus). */
export function setGlobalProgressHandler(fn: ProgressListener | undefined): void {
  globalProgressHandler = fn;
}

/** Formats a child exit like Go's *exec.ExitError ("exit status 1", "signal: killed"). */
export function formatExit(code: number | null, signal: NodeJS.Signals | null): string | undefined {
  if (signal) {
    const names: Record<string, string> = {
      SIGKILL: 'killed',
      SIGTERM: 'terminated',
      SIGINT: 'interrupt',
      SIGSEGV: 'segmentation fault',
      SIGABRT: 'aborted',
      SIGHUP: 'hangup',
      SIGPIPE: 'broken pipe',
    };
    return `signal: ${names[signal] ?? signal}`;
  }
  if (code !== null && code !== 0) return `exit status ${code}`;
  return undefined;
}

/** Resolves the executable: the literal `node` runs this Node binary unless MCP_META_NODE_BIN says otherwise. */
export function resolveCommand(command: string[]): [string, string[]] {
  const [bin, ...args] = command;
  if (bin === 'node') return [process.env.MCP_META_NODE_BIN || process.execPath, args];
  return [bin, args];
}

const ERRNO_TEXT: Record<string, string> = {
  ENOENT: 'no such file or directory',
  ENOTDIR: 'not a directory',
  EACCES: 'permission denied',
};

/** Why chdir into dir would fail (Go's errno text), or undefined when it is a usable directory. */
function workdirError(dir: string): string | undefined {
  try {
    if (!statSync(dir).isDirectory()) return ERRNO_TEXT.ENOTDIR;
    return undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    return ERRNO_TEXT[code] ?? (err as Error).message;
  }
}

/** Spawns a child and resolves once it started, or rejects like Go's cmd.Start(). */
export function spawnChild(bin: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(bin, args, {
        cwd: options.cwd || undefined,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Go sets Setpgid so terminal signals do not reach the pods. On Windows a detached child gets a console.
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      reject(new Error(`start process: ${(err as Error).message}`));
      return;
    }
    const onError = (err: NodeJS.ErrnoException) => {
      child.removeListener('spawn', onSpawn);
      const cwdErr = options.cwd ? workdirError(options.cwd) : undefined;
      if (cwdErr) {
        // Go sets SysProcAttr, so a bad Dir surfaces as the child's failed chdir: "fork/exec <bin>: <errno>".
        reject(new Error(`start process: fork/exec ${bin}: ${cwdErr}`));
      } else if (err.code === 'ENOENT') {
        reject(new Error(`start process: exec: ${JSON.stringify(bin)}: executable file not found in $PATH`));
      } else {
        reject(new Error(`start process: ${err.message}`));
      }
    };
    const onSpawn = () => {
      child.removeListener('error', onError);
      child.on('error', () => undefined);
      resolve(child);
    };
    child.once('error', onError);
    child.once('spawn', onSpawn);
  });
}

/** Splits a stream into lines with Go's bufio.Scanner semantics (max token size, stops on overflow). */
export function readLines(
  stream: NodeJS.ReadableStream,
  maxLine: number,
  onLine: (line: string) => void,
  onError: (err: Error) => void,
): void {
  let buf = '';
  let failed = false;
  stream.setEncoding?.('utf8');
  stream.on('data', (chunk: string | Buffer) => {
    if (failed) return;
    buf += chunk.toString();
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (Buffer.byteLength(line) > maxLine) {
        failed = true;
        onError(new Error('bufio.Scanner: token too long'));
        return;
      }
      onLine(line);
    }
    if (Buffer.byteLength(buf) > maxLine) {
      failed = true;
      onError(new Error('bufio.Scanner: token too long'));
    }
  });
  stream.on('end', () => {
    if (!failed && buf.length > 0) {
      onLine(buf.endsWith('\r') ? buf.slice(0, -1) : buf);
      buf = '';
    }
  });
}

interface Pending {
  resolve: (resp: { result?: unknown; error?: ErrorObject }) => void;
  reject: (err: Error) => void;
}

/**
 * How a failed inter-pod handler call is answered, following the three Go implementations:
 * - 'jsonrpc-only' (supervisor pods): a JsonRpcError (anywhere in the cause chain) is answered with its code; other
 *   errors get no answer.
 * - 'all-as-pod-error' (subprocess runtime): a RuntimeRpcError is answered with its code; any other error as -32000.
 * - 'runtime-only' (drun runtime): only a RuntimeRpcError (anywhere in the cause chain) is answered.
 */
export type InterPodErrorMode = 'jsonrpc-only' | 'all-as-pod-error' | 'runtime-only';

function causeChainFind<T>(err: unknown, match: (e: unknown) => e is T): T | undefined {
  for (let e: unknown = err, depth = 0; e !== undefined && e !== null && depth < 32; e = (e as { cause?: unknown }).cause, depth++) {
    if (match(e)) return e;
  }
  return undefined;
}

function isJsonRpcError(e: unknown): e is JsonRpcError {
  return e instanceof JsonRpcError;
}

function isRuntimeRpcError(e: unknown): e is RuntimeRpcError {
  return e instanceof RuntimeRpcError;
}

/** The error object sent back for a failed inter-pod call, or undefined when Go sent nothing. */
export function interPodErrorResponse(mode: InterPodErrorMode, err: unknown): ErrorObject | undefined {
  switch (mode) {
    case 'jsonrpc-only': {
      const rpc = causeChainFind(err, isJsonRpcError);
      return rpc ? { code: rpc.code, message: rpc.message } : undefined;
    }
    case 'all-as-pod-error':
      if (err instanceof RuntimeRpcError) return { code: err.code, message: err.rpcMessage };
      return { code: -32000, message: err instanceof Error ? err.message : String(err) };
    case 'runtime-only': {
      const rpc = causeChainFind(err, isRuntimeRpcError);
      return rpc ? { code: rpc.code, message: rpc.rpcMessage } : undefined;
    }
  }
}

export interface StdioPeerOptions {
  /** "pod" for supervisor pods, "instance" for runtime instances (only changes messages). */
  noun: 'pod' | 'instance';
  interPodErrorMode: InterPodErrorMode;
}

/**
 * JSON-RPC over a child's stdio: request/response correlation, progress notifications and inter-pod calls.
 * Shared by supervisor pods, subprocess runtime instances and container exec sessions.
 */
export class StdioPeer {
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private interPodHandler?: InterPodCallHandler;
  private interPodHandlerWithContract?: InterPodCallHandlerWithContract;
  private readonly progressSubs = new Set<ProgressListener>();
  private closed = false;

  constructor(
    private readonly name: string,
    private readonly stdin: NodeJS.WritableStream,
    private readonly logger: Logger,
    private readonly options: StdioPeerOptions,
  ) {
    stdin.on('error', (err: Error) => this.logger.debug('stdin error', { error: err.message }));
  }

  setInterPodHandler(handler: InterPodCallHandler): void {
    this.interPodHandler = handler;
  }

  setInterPodHandlerWithContract(handler: InterPodCallHandlerWithContract): void {
    this.interPodHandlerWithContract = handler;
  }

  hasInterPodHandler(): boolean {
    return this.interPodHandler !== undefined || this.interPodHandlerWithContract !== undefined;
  }

  subscribeProgress(listener: ProgressListener): () => void {
    this.progressSubs.add(listener);
    return () => this.progressSubs.delete(listener);
  }

  private emitProgress(params: unknown): void {
    for (const sub of this.progressSubs) {
      try {
        sub(params);
      } catch {
        // A subscriber must never break the reader.
      }
    }
    globalProgressHandler?.(params);
  }

  /** Handles one stdout line from the child. */
  handleLine(line: string): void {
    if (line === '') return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      this.logger.warn(`invalid JSON from ${this.options.noun}`, { error: (err as Error).message, line });
      return;
    }
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
      this.logger.warn(`invalid JSON from ${this.options.noun}`, { error: 'not an object', line });
      return;
    }
    const obj = msg as Record<string, unknown>;
    if ('method' in obj) {
      if (obj.method === 'progress') {
        if ('params' in obj) this.emitProgress(obj.params);
        return;
      }
      this.handleInterPodRequest(obj);
      return;
    }
    const id = obj.id;
    if (id === null || id === undefined) {
      this.logger.warn('received response with null ID');
      return;
    }
    const numericId = typeof id === 'number' ? Math.trunc(id) : 0;
    const waiter = this.pending.get(numericId);
    if (!waiter) {
      this.logger.warn('received response for unknown request', { id: numericId });
      return;
    }
    this.pending.delete(numericId);
    const error = obj.error as ErrorObject | undefined;
    waiter.resolve(error ? { error } : { result: obj.result });
  }

  private handleInterPodRequest(req: Record<string, unknown>): void {
    const id = req.id ?? null;
    const method = typeof req.method === 'string' ? req.method : '';
    if (method !== '__mcp_meta_call__') {
      this.logger.warn('unknown inter-pod method', { method });
      this.sendResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown method: ' + method } });
      return;
    }
    if (!this.hasInterPodHandler()) {
      this.logger.warn('no inter-pod handler configured');
      this.sendResponse({ jsonrpc: '2.0', id, error: { code: -32603, message: 'inter-pod calls not configured' } });
      return;
    }
    const params = req.params;
    let invalid: string | undefined;
    if (params === undefined) invalid = 'unexpected end of JSON input';
    else if (params !== null && (typeof params !== 'object' || Array.isArray(params))) {
      invalid = `json: cannot unmarshal ${Array.isArray(params) ? 'array' : typeof params} into Go value of type struct`;
    } else if (params !== null) {
      const p = params as Record<string, unknown>;
      if (p.tool !== undefined && p.tool !== null && typeof p.tool !== 'string') {
        invalid = `json: cannot unmarshal ${typeof p.tool} into Go struct field .tool of type string`;
      } else if (p.contract !== undefined && p.contract !== null && (typeof p.contract !== 'object' || Array.isArray(p.contract))) {
        invalid = `json: cannot unmarshal ${typeof p.contract} into Go struct field .contract`;
      }
    }
    if (invalid !== undefined) {
      this.sendResponse({ jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid params: ' + invalid } });
      return;
    }
    const p = (params ?? {}) as Record<string, unknown>;
    const tool = typeof p.tool === 'string' ? p.tool : '';
    const args = p.args ?? undefined;
    const contract = (p.contract ?? undefined) as ContractExpectation | undefined;

    void (async () => {
      const [ctx, cancel] = Context.background().withTimeout(30_000);
      try {
        let result: unknown;
        if (this.interPodHandlerWithContract) {
          result = await this.interPodHandlerWithContract(ctx, this.name, tool, args, contract);
        } else if (this.interPodHandler) {
          if (contract) this.logger.warn('contract verification requested but not supported by handler');
          result = await this.interPodHandler(ctx, this.name, tool, args);
        }
        const resp: Record<string, unknown> = { jsonrpc: '2.0', id };
        if (result !== undefined && result !== null) resp.result = result;
        this.sendResponse(resp);
      } catch (err) {
        const error = interPodErrorResponse(this.options.interPodErrorMode, err);
        if (error) this.sendResponse({ jsonrpc: '2.0', id, error });
      } finally {
        cancel();
      }
    })();
  }

  private sendResponse(resp: Record<string, unknown>): void {
    try {
      this.stdin.write(JSON.stringify(resp) + '\n');
    } catch (err) {
      this.logger.error('failed to write inter-pod response', { error: (err as Error).message });
    }
  }

  /** Sends a request and waits for its response, the context or the peer's death. */
  async call(ctx: Context, method: string, params: unknown, diedMessage: string): Promise<unknown> {
    const id = ++this.nextId;
    let settle!: Pending;
    const responded = new Promise<{ result?: unknown; error?: ErrorObject }>((resolve, reject) => {
      settle = { resolve, reject };
    });
    this.pending.set(id, settle);
    try {
      const req: Record<string, unknown> = { jsonrpc: '2.0', id, method };
      if (params !== undefined && params !== null) req.params = params;
      if (this.closed || !(this.stdin as NodeJS.WritableStream & { writable?: boolean }).writable) {
        throw new Error('send request: write to stdin: file already closed');
      }
      try {
        this.stdin.write(JSON.stringify(req) + '\n');
      } catch (err) {
        throw new Error(`send request: write to stdin: ${(err as Error).message}`, { cause: err });
      }
      this.onSent?.();
      if (ctx.deadline !== undefined) {
        this.logger.info(`${this.options.noun}.Call waiting`, { method, id, deadline_in: `${Math.round((ctx.deadline - Date.now()) / 1000)}s` });
      } else {
        this.logger.info(`${this.options.noun}.Call waiting`, { method, id, deadline: 'none' });
      }
      const outcome = await Promise.race([
        responded,
        ctx.whenDone().then((err) => {
          this.logger.warn(`${this.options.noun}.Call context cancelled`, { method, id, err: err.message });
          throw err;
        }),
      ]);
      this.logger.info(`${this.options.noun}.Call response received`, { method, id });
      if (outcome.error) {
        throw new JsonRpcError(outcome.error.code, outcome.error.message, outcome.error.data);
      }
      return outcome.result;
    } catch (err) {
      if (err instanceof PeerClosedError) throw new Error(diedMessage, { cause: err });
      throw err;
    } finally {
      this.pending.delete(id);
    }
  }

  /** Hook used by owners to count calls once the request is written. */
  onSent?: () => void;

  /** Fails every pending call (the child exited). */
  close(): void {
    this.closed = true;
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      waiter.reject(new PeerClosedError());
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
}

class PeerClosedError extends Error {}

/** A pod running as a local child process (Go: supervisor.Pod). */
export class Pod implements PodInterface {
  private child?: ChildProcess;
  private peer?: StdioPeer;
  private state = PodState.Starting;
  private readonly startedAt = new Date();
  private callCount = 0;
  private lastError = '';
  private readonly logger: Logger;
  private healthTimer?: NodeJS.Timeout;
  private stopPromise?: Promise<void>;
  private resolveDone!: () => void;
  readonly done: Promise<void> = new Promise((resolve) => (this.resolveDone = resolve));
  private finished = false;
  private pendingHandler?: InterPodCallHandler;
  private pendingHandlerWithContract?: InterPodCallHandlerWithContract;
  private readonly preSubscribers = new Set<ProgressListener>();

  private constructor(
    readonly name: string,
    private readonly spec: PodSpec,
    logger: Logger,
    private readonly peerOptions: StdioPeerOptions,
  ) {
    this.logger = logger.with(peerOptions.noun === 'pod' ? { pod: name } : { instance: name });
  }

  /** Spawns the pod (Go: newPod). */
  static async create(name: string, spec: PodSpec, logger: Logger, peerOptions?: StdioPeerOptions, extraEnv?: Record<string, string>): Promise<Pod> {
    const pod = new Pod(name, spec, logger, peerOptions ?? { noun: 'pod', interPodErrorMode: 'jsonrpc-only' });
    await pod.start(extraEnv);
    return pod;
  }

  private async start(extraEnv?: Record<string, string>): Promise<void> {
    if (this.spec.command.length === 0) throw new Error(`pod ${this.name}: empty command`);
    if (this.spec.workdir !== '') this.logger.debug('setting workdir', { workdir: this.spec.workdir });
    // Go passed os.Environ(); the port forwards an allowlist (see pod-env.ts), then spec.env and the extras.
    const env: NodeJS.ProcessEnv = { ...podBaseEnv(), ...this.spec.env, ...extraEnv };
    const [bin, args] = resolveCommand(this.spec.command);
    const child = await spawnChild(bin, args, { cwd: this.spec.workdir, env });
    this.child = child;
    const peer = new StdioPeer(this.name, child.stdin!, this.logger, this.peerOptions);
    peer.onSent = () => {
      this.callCount++;
    };
    if (this.pendingHandlerWithContract) peer.setInterPodHandlerWithContract(this.pendingHandlerWithContract);
    if (this.pendingHandler) peer.setInterPodHandler(this.pendingHandler);
    for (const sub of this.preSubscribers) peer.subscribeProgress(sub);
    this.peer = peer;
    this.logger.info(`${this.peerOptions.noun} started`, { pid: child.pid });

    const bufSize = this.spec.maxResponseSize && this.spec.maxResponseSize > 0 ? this.spec.maxResponseSize + 1024 : 1024 * 1024;
    readLines(
      child.stdout!,
      bufSize,
      (line) => peer.handleLine(line),
      (err) => {
        if (this.state === PodState.Running) this.logger.error('stdout read error', { error: err.message });
      },
    );
    readLines(
      child.stderr!,
      64 * 1024,
      (line) => this.logger.info(`${this.peerOptions.noun} stderr`, { line }),
      () => undefined,
    );
    child.once('close', (code, signal) => this.onExit(code, signal));

    this.state = PodState.Running;
    if (this.spec.healthCheck?.enabled) this.startHealthCheck();
  }

  private startHealthCheck(): void {
    const interval = this.spec.healthCheck!.interval > 0 ? this.spec.healthCheck!.interval : 30_000;
    this.healthTimer = setInterval(() => void this.performHealthCheck(), interval);
    this.healthTimer.unref();
  }

  private async performHealthCheck(): Promise<void> {
    if (this.getState() !== PodState.Running) return;
    const [ctx, cancel] = Context.background().withTimeout(5000);
    try {
      const result = await this.call(ctx, 'ping');
      if (result === null || typeof result !== 'object') {
        this.logger.warn('health check invalid response', { error: 'json: cannot unmarshal into struct' });
        return;
      }
      this.logger.debug('health check passed', { status: (result as Record<string, unknown>).status });
    } catch (err) {
      this.logger.warn('health check failed', { error: (err as Error).message });
    } finally {
      cancel();
    }
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.peer?.close();
    if (this.healthTimer) clearInterval(this.healthTimer);
    const current = this.state;
    const exitErr = formatExit(code, signal);
    if (exitErr) {
      if (current === PodState.Stopping) {
        this.state = PodState.Stopped;
        this.logger.info(`${this.peerOptions.noun} stopped`, { exit_status: exitErr });
      } else {
        this.state = PodState.Crashed;
        this.lastError = exitErr;
        this.logger.error(`${this.peerOptions.noun} crashed`, { error: exitErr, previous_state: current });
      }
    } else {
      this.state = PodState.Stopped;
      this.logger.info(`${this.peerOptions.noun} stopped`);
    }
    this.finished = true;
    this.resolveDone();
  }

  subscribeProgress(listener: ProgressListener): () => void {
    if (this.peer) return this.peer.subscribeProgress(listener);
    this.preSubscribers.add(listener);
    return () => this.preSubscribers.delete(listener);
  }

  setInterPodHandler(handler: InterPodCallHandler): void {
    this.pendingHandler = handler;
    this.peer?.setInterPodHandler(handler);
  }

  setInterPodHandlerWithContract(handler: InterPodCallHandlerWithContract): void {
    this.pendingHandlerWithContract = handler;
    this.peer?.setInterPodHandlerWithContract(handler);
  }

  async call(ctx: Context, method: string, params?: unknown): Promise<unknown> {
    if (this.getState() !== PodState.Running || !this.peer) {
      throw new Error(`${this.peerOptions.noun} ${this.name} is not running (state: ${this.getState()})`);
    }
    const died = `${this.peerOptions.noun} ${this.name} died while waiting for response`;
    if (this.finished) throw new Error(died);
    return this.peer.call(ctx, method, params, died);
  }

  /** Sends "shutdown", waits up to shutdownTimeout for the exit, then kills (Go: Pod.Stop). */
  stop(ctx: Context): Promise<void> {
    if (!this.stopPromise) this.stopPromise = this.doStop(ctx);
    return this.stopPromise;
  }

  private async doStop(ctx: Context): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    const [shutdownCtx, cancel] = ctx.withTimeout(this.spec.shutdownTimeout);
    try {
      try {
        await this.call(shutdownCtx, 'shutdown');
      } catch (err) {
        this.logger.warn('shutdown request failed', { error: (err as Error).message });
      }
      const outcome = await Promise.race([this.done.then(() => 'done' as const), shutdownCtx.whenDone().then(() => 'timeout' as const)]);
      if (outcome === 'done') return;
      this.state = PodState.Stopping;
      this.logger.warn('shutdown timeout, killing process');
      let killErr: Error | undefined;
      try {
        if (this.child && !this.child.kill('SIGKILL') && this.child.exitCode === null && this.child.signalCode === null) {
          killErr = new Error('kill process: os: process already finished');
        }
      } catch (err) {
        killErr = new Error(`kill process: ${(err as Error).message}`);
      }
      await this.done;
      if (killErr) throw killErr;
    } finally {
      cancel();
    }
  }

  status(): PodStatus {
    return {
      name: this.name,
      pid: this.child?.pid ?? 0,
      state: this.getState(),
      startedAt: this.startedAt,
      callCount: this.callCount,
      lastError: this.lastError,
    };
  }

  getState(): PodState {
    return this.state;
  }

  /** The child's PID (0 before start). */
  pid(): number {
    return this.child?.pid ?? 0;
  }
}
