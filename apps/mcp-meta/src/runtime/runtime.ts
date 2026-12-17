import type { Context } from '@/common/context';
import { JsonRpcError, type ContractExpectation } from '@/jsonrpc/jsonrpc';
import type { PodSpec, ResourceSpec } from '@/registry/manifest';

/** A pluggable execution backend (subprocess, container, Soroban, ...). */
export interface Runtime {
  name(): string;
  spawn(ctx: Context, spec: InstanceSpec): Promise<Instance>;
  close(): Promise<void>;
}

export interface InstanceSpec {
  name: string;
  podSpec?: PodSpec;
  image?: string;
  resources: ResourceLimits;
  env?: Record<string, string>;
  replicaId?: string;
}

export interface ResourceLimits {
  cpuCores: number;
  memoryMB: number;
  diskMB: number;
  /** Milliseconds. */
  maxRuntime: number;
}

export enum InstanceState {
  Starting = 'starting',
  Running = 'running',
  Stopping = 'stopping',
  Stopped = 'stopped',
  Crashed = 'crashed',
}

export interface InstanceStatus {
  id: string;
  name: string;
  state: InstanceState;
  pid: number;
  address: string;
  startedAt: Date;
  callCount: number;
  lastError: string;
}

export type InterPodHandler = (
  ctx: Context,
  sourcePod: string,
  targetTool: string,
  args: unknown,
  contract: ContractExpectation | undefined,
) => Promise<unknown>;

export interface Instance {
  id(): string;
  name(): string;
  call(ctx: Context, method: string, params?: unknown): Promise<unknown>;
  stop(ctx: Context): Promise<void>;
  status(): InstanceStatus;
  setInterPodHandler(handler: InterPodHandler): void;
}

/**
 * A JSON-RPC error answered by a runtime instance (Go: runtime.jsonRPCError). Deliberately not a JsonRpcError: the
 * router and the HTTP layer treat it as a plain pod error, as Go did with its separate type.
 */
export class RuntimeRpcError extends Error {
  constructor(
    readonly code: number,
    readonly rpcMessage: string,
  ) {
    super(`JSON-RPC error ${code}: ${rpcMessage}`);
    this.name = 'RuntimeRpcError';
  }
}

/** Re-types an error response read from an instance's stdio as a RuntimeRpcError; other errors pass through. */
export function asRuntimeError(err: unknown): unknown {
  return err instanceof JsonRpcError ? new RuntimeRpcError(err.code, err.message) : err;
}

/** Converts manifest resources to limits (defaults: 0.5 CPU, 256 MB, 1024 MB disk, 5 min). */
export function parseResourceLimits(spec: ResourceSpec | undefined): ResourceLimits {
  const limits: ResourceLimits = { cpuCores: 0.5, memoryMB: 256, diskMB: 1024, maxRuntime: 5 * 60_000 };
  if (!spec) return limits;
  if (spec.cpu) {
    const cpu = Number(spec.cpu);
    if (spec.cpu.trim() !== '' && Number.isFinite(cpu) && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(spec.cpu.trim())) limits.cpuCores = cpu;
  }
  if (spec.memory) limits.memoryMB = parseMemory(spec.memory);
  if (spec.ephemeralStorage) limits.diskMB = parseMemory(spec.ephemeralStorage);
  if (spec.timeout && spec.timeout > 0) limits.maxRuntime = spec.timeout;
  return limits;
}

/** Parses "512Mi", "1Gi", "256" (MB) to megabytes. */
export function parseMemory(s: string): number {
  if (s === '') return 256;
  let value = 0;
  let unit = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c < '0' || c > '9') {
      if (i > 0) value = Number.parseInt(s.slice(0, i), 10);
      unit = s.slice(i);
      break;
    }
    if (i === s.length - 1) value = Number.parseInt(s, 10);
  }
  switch (unit) {
    case 'Ki':
    case 'K':
      return Math.trunc(value / 1024);
    case 'Mi':
    case 'M':
    case '':
      return value;
    case 'Gi':
    case 'G':
      return value * 1024;
    case 'Ti':
    case 'T':
      return value * 1024 * 1024;
    default:
      return value;
  }
}

/** time.Now().UnixNano() as a string (millisecond clock + high-resolution suffix). */
export function unixNano(): string {
  return (BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n)).toString();
}
