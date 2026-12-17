import type { Writer } from '@/common/writer';

/** Identifies a runtime backend implementation. */
export const BackendType = {
  Docker: 'docker',
  Firecracker: 'firecracker',
  /** Apple Virtualization.framework. */
  VZ: 'vz',
  /** Lightweight process sandbox. */
  Sandbox: 'sandbox',
} as const;
export type BackendType = (typeof BackendType)[keyof typeof BackendType];

/** Lifecycle status of an instance. */
export const InstanceStatus = {
  Created: 'created',
  Running: 'running',
  Paused: 'paused',
  Stopped: 'stopped',
  Dead: 'dead',
  Unknown: 'unknown',
} as const;
export type InstanceStatus = (typeof InstanceStatus)[keyof typeof InstanceStatus];

/** A directory or volume mount. */
export interface Mount {
  /** Host path or volume name. */
  source: string;
  /** Path inside the instance. */
  target: string;
  readOnly?: boolean;
  /** `bind`, `volume` or `tmpfs`. */
  type?: string;
}

/** A port mapping. */
export interface PortBinding {
  /** Host IP to bind. Empty or unset binds to 127.0.0.1; pass `0.0.0.0` to publish on every interface. */
  hostIp?: string;
  /** Host port or range. */
  hostPort?: string;
  containerPort: string;
  /** `tcp` or `udp` (default `tcp`). */
  protocol?: string;
}

/** Resource constraints. */
export interface ResourceLimits {
  /** Number of CPU cores (0.5, 1, 2, ...). */
  cpuCores?: number;
  memoryMb?: number;
  diskMb?: number;
  maxPids?: number;
}

/** Network settings. */
export interface NetworkConfig {
  /** `bridge`, `host`, `none` or `container:<name>`. */
  mode?: string;
  networks?: string[];
  dnsServers?: string[];
  hostname?: string;
}

/** What to create. */
export interface InstanceSpec {
  name?: string;
  /** Docker/OCI image or VM image path. */
  image?: string;
  command?: string[];
  workdir?: string;
  env?: Record<string, string>;
  mounts?: Mount[];
  ports?: PortBinding[];
  resources?: ResourceLimits;
  network?: NetworkConfig;
  labels?: Record<string, string>;
}

/** Command execution options. */
export interface ExecOptions {
  tty?: boolean;
  detach?: boolean;
  privileged?: boolean;
  user?: string;
  workingDir?: string;
  /** Additional `KEY=value` variables. */
  env?: string[];
  stdin?: NodeJS.ReadableStream;
  stdout?: Writer;
  stderr?: Writer;
}

/** Result of a command execution. */
export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Information about an instance. */
export interface InstanceInfo {
  id: string;
  name: string;
  status: InstanceStatus;
  ipAddress?: string;
  /** Port mappings (`container/proto` → host port). */
  ports?: Record<string, string>;
  startedAt?: string;
  labels?: Record<string, string>;
}

/**
 * Container/VM execution across isolation technologies (Docker, Firecracker, Apple
 * Virtualization.framework and a process sandbox). Go's `ctx` becomes the optional `signal`.
 */
export interface RuntimeBackend {
  name(): string;
  type(): BackendType;
  available(): Promise<boolean>;

  create(spec: InstanceSpec, signal?: AbortSignal): Promise<string>;
  start(id: string, signal?: AbortSignal): Promise<void>;
  /** Stops the instance; `timeout` is in seconds (Go's `timeout int`), 0 for the backend default. */
  stop(id: string, timeout: number, signal?: AbortSignal): Promise<void>;
  remove(id: string, signal?: AbortSignal): Promise<void>;
  inspect(id: string, signal?: AbortSignal): Promise<InstanceInfo>;

  exec(id: string, cmd: string[], opts?: ExecOptions, signal?: AbortSignal): Promise<ExecResult>;
  execInteractive(id: string, cmd: string[], opts?: ExecOptions, signal?: AbortSignal): Promise<void>;

  pullImage(name: string, signal?: AbortSignal): Promise<void>;
  hasImage(name: string, signal?: AbortSignal): Promise<boolean>;

  close(): Promise<void>;
}
