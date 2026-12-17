/**
 * Public runtime API (Go's `drun/runtime` package, which mcp-meta imports): backend types,
 * the registry and the backend constructors.
 */
import { BackendType, InstanceStatus, type RuntimeBackend } from '@/runtime/backend';
import { newDockerBackend as newInternalDockerBackend } from '@/runtime/docker/backend';
import { newFirecrackerBackend as newInternalFirecrackerBackend } from '@/runtime/firecracker/backend';
import { Registry } from '@/runtime/registry';
import { SandboxBackend } from '@/runtime/sandbox/backend';
import { newVZBackend as newInternalVZBackend } from '@/runtime/vz/backend';

export { BackendType, InstanceStatus, Registry };
export type {
  ExecOptions,
  ExecResult,
  InstanceInfo,
  InstanceSpec,
  Mount,
  NetworkConfig,
  PortBinding,
  ResourceLimits,
  RuntimeBackend,
} from '@/runtime/backend';
export type { Writer } from '@/common/writer';

/** Go's flat constant names, for code ported from the Go API. */
export const BackendDocker = BackendType.Docker;
export const BackendFirecracker = BackendType.Firecracker;
export const BackendVZ = BackendType.VZ;
export const BackendSandbox = BackendType.Sandbox;

export const StatusCreated = InstanceStatus.Created;
export const StatusRunning = InstanceStatus.Running;
export const StatusPaused = InstanceStatus.Paused;
export const StatusStopped = InstanceStatus.Stopped;
export const StatusDead = InstanceStatus.Dead;
export const StatusUnknown = InstanceStatus.Unknown;

/** A new, empty backend registry. */
export function newRegistry(): Registry {
  return new Registry();
}

/**
 * A Docker backend for `host`; with an empty host it tries `DOCKER_HOST`, the common socket
 * paths and (on Windows) the Docker Desktop named pipe.
 */
export function newDockerBackend(host = '', signal?: AbortSignal): Promise<RuntimeBackend> {
  return newInternalDockerBackend(host, signal);
}

/** A process sandbox backend whose instance directories live under `baseDir` (default: OS temp dir). */
export function newSandboxBackend(baseDir = ''): RuntimeBackend {
  return new SandboxBackend(baseDir);
}

/** A Virtualization.framework backend; throws on platforms other than macOS. */
export function newVZBackend(platform: NodeJS.Platform = process.platform): RuntimeBackend {
  if (platform !== 'darwin') {
    throw new Error('VZ backend is only available on macOS');
  }
  return newInternalVZBackend(platform);
}

/** A Firecracker backend; throws on platforms other than Linux. */
export function newFirecrackerBackend(socketPath = '', platform: NodeJS.Platform = process.platform): RuntimeBackend {
  if (platform !== 'linux') {
    throw new Error('Firecracker backend is only available on Linux');
  }
  return newInternalFirecrackerBackend(socketPath, platform);
}
