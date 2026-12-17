import { execFileSync } from 'node:child_process';
import { atoi, ZERO_TIME_RFC3339, formatRfc3339 } from '@/common/format';
import {
  BackendType,
  InstanceStatus,
  type ExecOptions,
  type ExecResult,
  type InstanceInfo,
  type InstanceSpec,
  type RuntimeBackend,
} from '@/runtime/backend';

/** Error of every operation on platforms other than macOS (Go's `backend_other.go`). */
export const VZ_UNSUPPORTED = 'VZ backend is only available on macOS';

interface VzInstance {
  id: string;
  name: string;
  spec: InstanceSpec;
  status: InstanceStatus;
  createdAt: Date;
  startedAt?: Date;
  ipAddress: string;
}

export interface VZBackendOptions {
  /** Whether Virtualization.framework is usable (Go's zero value: false). */
  available?: boolean;
  /** Platform the backend behaves as (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

export interface MacOSVersion {
  major: number;
  minor: number;
  patch: number;
}

let lastId = 0n;

/** `time.Now().UnixNano()`, strictly increasing within the process. */
function generateId(): string {
  const now = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n);
  lastId = now > lastId ? now : lastId + 1n;
  return `${lastId}`;
}

function notFound(id: string): Error {
  return new Error(`instance ${JSON.stringify(id)} not found`);
}

/**
 * `RuntimeBackend` on Apple's Virtualization.framework (macOS 11+). Like the Go version this is a
 * stub: instances are tracked but no VM is booted yet and exec is not implemented. On other
 * platforms every operation fails with `VZ_UNSUPPORTED`.
 */
export class VZBackend implements RuntimeBackend {
  private readonly instances = new Map<string, VzInstance>();
  private readonly supported: boolean;
  private readonly isAvailable: boolean;

  /** `new VZBackend()` is Go's zero `&VZBackend{}` (never available). */
  constructor(options: VZBackendOptions = {}) {
    this.supported = (options.platform ?? process.platform) === 'darwin';
    this.isAvailable = this.supported && (options.available ?? false);
  }

  name(): string {
    return 'vz';
  }

  type(): BackendType {
    return BackendType.VZ;
  }

  available(): Promise<boolean> {
    return Promise.resolve(this.isAvailable);
  }

  private unsupported(): Error | undefined {
    return this.supported ? undefined : new Error(VZ_UNSUPPORTED);
  }

  create(spec: InstanceSpec, _signal?: AbortSignal): Promise<string> {
    const unsupported = this.unsupported();
    if (unsupported) {
      return Promise.reject(unsupported);
    }
    if (!this.isAvailable) {
      return Promise.reject(new Error('Virtualization.framework is not available'));
    }

    const id = generateId();
    const name = spec.name || `vz-${id.slice(0, 8)}`;
    this.instances.set(id, {
      id,
      name,
      spec,
      status: InstanceStatus.Created,
      createdAt: new Date(),
      ipAddress: '',
    });
    // TODO (as in Go): build the VirtualMachineConfiguration (bootloader, CPU, memory, NAT network, disks).
    return Promise.resolve(id);
  }

  start(id: string, _signal?: AbortSignal): Promise<void> {
    const unsupported = this.unsupported();
    if (unsupported) {
      return Promise.reject(unsupported);
    }
    const instance = this.instances.get(id);
    if (!instance) {
      return Promise.reject(notFound(id));
    }
    if (instance.status !== InstanceStatus.Running) {
      // TODO (as in Go): start the VM.
      instance.status = InstanceStatus.Running;
      instance.startedAt = new Date();
    }
    return Promise.resolve();
  }

  /** `timeout` in seconds (unused until VMs are real). */
  stop(id: string, _timeout: number, _signal?: AbortSignal): Promise<void> {
    const unsupported = this.unsupported();
    if (unsupported) {
      return Promise.reject(unsupported);
    }
    const instance = this.instances.get(id);
    if (!instance) {
      return Promise.reject(notFound(id));
    }
    if (instance.status === InstanceStatus.Running) {
      // TODO (as in Go): RequestStop(), then Stop() after the timeout.
      instance.status = InstanceStatus.Stopped;
    }
    return Promise.resolve();
  }

  remove(id: string, _signal?: AbortSignal): Promise<void> {
    const unsupported = this.unsupported();
    if (unsupported) {
      return Promise.reject(unsupported);
    }
    const instance = this.instances.get(id);
    if (!instance) {
      return Promise.reject(notFound(id));
    }
    if (instance.status === InstanceStatus.Running) {
      instance.status = InstanceStatus.Stopped;
    }
    this.instances.delete(id);
    return Promise.resolve();
  }

  inspect(id: string, _signal?: AbortSignal): Promise<InstanceInfo> {
    const unsupported = this.unsupported();
    if (unsupported) {
      return Promise.reject(unsupported);
    }
    const instance = this.instances.get(id);
    if (!instance) {
      return Promise.reject(notFound(id));
    }
    return Promise.resolve({
      id: instance.id,
      name: instance.name,
      status: instance.status,
      ipAddress: instance.ipAddress,
      startedAt: instance.startedAt ? formatRfc3339(instance.startedAt) : ZERO_TIME_RFC3339,
      labels: { ...instance.spec.labels },
    });
  }

  exec(id: string, _cmd: string[], _opts?: ExecOptions, _signal?: AbortSignal): Promise<ExecResult> {
    const unsupported = this.unsupported();
    if (unsupported) {
      return Promise.reject(unsupported);
    }
    const instance = this.instances.get(id);
    if (!instance) {
      return Promise.reject(notFound(id));
    }
    if (instance.status !== InstanceStatus.Running) {
      return Promise.reject(new Error('instance is not running'));
    }
    return Promise.reject(new Error('exec not yet implemented for VZ backend'));
  }

  execInteractive(id: string, _cmd: string[], _opts?: ExecOptions, _signal?: AbortSignal): Promise<void> {
    const unsupported = this.unsupported();
    if (unsupported) {
      return Promise.reject(unsupported);
    }
    const instance = this.instances.get(id);
    if (!instance) {
      return Promise.reject(notFound(id));
    }
    if (instance.status !== InstanceStatus.Running) {
      return Promise.reject(new Error('instance is not running'));
    }
    return Promise.reject(new Error('exec interactive not yet implemented for VZ backend'));
  }

  /** TODO (as in Go): download and prepare a Linux VM image. */
  pullImage(_name: string, _signal?: AbortSignal): Promise<void> {
    const unsupported = this.unsupported();
    return unsupported ? Promise.reject(unsupported) : Promise.resolve();
  }

  /** TODO (as in Go): check for a local VM image. */
  hasImage(_name: string, _signal?: AbortSignal): Promise<boolean> {
    const unsupported = this.unsupported();
    return unsupported ? Promise.reject(unsupported) : Promise.resolve(false);
  }

  close(): Promise<void> {
    for (const [id, instance] of this.instances) {
      if (instance.status === InstanceStatus.Running) {
        instance.status = InstanceStatus.Stopped;
      }
      this.instances.delete(id);
    }
    return Promise.resolve();
  }
}

/** Parses `sw_vers -productVersion` output (`14.2.1`). */
export function parseMacOSVersion(output: string): MacOSVersion {
  const parts = output.trim().split('.');
  if (parts.length < 2) {
    throw new Error('unexpected version format');
  }
  const major = atoi(parts[0] as string);
  const minor = atoi(parts[1] as string);
  let patch = 0;
  if (parts.length > 2) {
    try {
      patch = atoi(parts[2] as string);
    } catch {
      patch = 0;
    }
  }
  return { major, minor, patch };
}

/** Runs `sw_vers -productVersion`. */
export function getMacOSVersion(): MacOSVersion {
  return parseMacOSVersion(execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }));
}

/** True on macOS 11 (Big Sur) or later. */
export function checkVZAvailable(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'darwin') {
    return false;
  }
  try {
    return getMacOSVersion().major >= 11;
  } catch {
    return false;
  }
}

/** `NewVZBackend`: checks the macOS version on macOS; throws `VZ_UNSUPPORTED` elsewhere. */
export function newVZBackend(platform: NodeJS.Platform = process.platform): VZBackend {
  if (platform !== 'darwin') {
    throw new Error(VZ_UNSUPPORTED);
  }
  return new VZBackend({ available: checkVZAvailable(platform), platform });
}
