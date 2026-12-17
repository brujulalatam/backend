import { closeSync, openSync, rmSync, statSync } from 'node:fs';
import { lookPath } from '@/common/look-path';
import { ZERO_TIME_RFC3339, formatRfc3339 } from '@/common/format';
import {
  BackendType,
  InstanceStatus,
  type ExecOptions,
  type ExecResult,
  type InstanceInfo,
  type InstanceSpec,
  type RuntimeBackend,
} from '@/runtime/backend';

/** Error of every operation on platforms other than Linux (Go's `backend_other.go`). */
export const FIRECRACKER_UNSUPPORTED = 'Firecracker backend is only available on Linux with KVM support';

interface FcInstance {
  id: string;
  name: string;
  spec: InstanceSpec;
  status: InstanceStatus;
  createdAt: Date;
  startedAt?: Date;
  ipAddress: string;
  socketPath: string;
}

export interface FirecrackerBackendOptions {
  socketPath?: string;
  binaryPath?: string;
  /** Whether KVM and the firecracker binary were found (Go's zero value: false). */
  available?: boolean;
  /** Platform the backend behaves as (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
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
 * `RuntimeBackend` on Firecracker microVMs (Linux with KVM). Like the Go version this is a stub:
 * instances are tracked but no microVM is booted yet and exec is not implemented. On other
 * platforms every operation fails with `FIRECRACKER_UNSUPPORTED`.
 */
export class FirecrackerBackend implements RuntimeBackend {
  private readonly instances = new Map<string, FcInstance>();
  private readonly supported: boolean;
  private readonly isAvailable: boolean;
  readonly socketPath: string;
  readonly binaryPath: string;

  /** `new FirecrackerBackend()` is Go's zero `&FirecrackerBackend{}` (never available). */
  constructor(options: FirecrackerBackendOptions = {}) {
    this.supported = (options.platform ?? process.platform) === 'linux';
    this.isAvailable = this.supported && (options.available ?? false);
    this.socketPath = options.socketPath ?? '';
    this.binaryPath = options.binaryPath ?? '';
  }

  name(): string {
    return 'firecracker';
  }

  type(): BackendType {
    return BackendType.Firecracker;
  }

  available(): Promise<boolean> {
    return Promise.resolve(this.isAvailable);
  }

  private unsupported(): Error | undefined {
    return this.supported ? undefined : new Error(FIRECRACKER_UNSUPPORTED);
  }

  create(spec: InstanceSpec, _signal?: AbortSignal): Promise<string> {
    const unsupported = this.unsupported();
    if (unsupported) {
      return Promise.reject(unsupported);
    }
    if (!this.isAvailable) {
      return Promise.reject(new Error('Firecracker is not available'));
    }

    const id = generateId();
    const name = spec.name || `fc-${id.slice(0, 8)}`;
    this.instances.set(id, {
      id,
      name,
      spec,
      status: InstanceStatus.Created,
      createdAt: new Date(),
      ipAddress: '',
      socketPath: `/tmp/firecracker-${id}.sock`,
    });
    // TODO (as in Go): create the microVM (machine config, kernel + rootfs, tap network, drives, limits).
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
      // TODO (as in Go): boot the microVM.
      instance.status = InstanceStatus.Running;
      instance.startedAt = new Date();
    }
    return Promise.resolve();
  }

  /** `timeout` in seconds (unused until microVMs are real). */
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
      // TODO (as in Go): graceful shutdown, then stop the VMM.
      instance.status = InstanceStatus.Stopped;
      rmSync(instance.socketPath, { force: true });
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
    rmSync(instance.socketPath, { force: true });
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
    return Promise.reject(new Error('exec not yet implemented for Firecracker backend'));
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
    return Promise.reject(new Error('exec interactive not yet implemented for Firecracker backend'));
  }

  /** TODO (as in Go): prepare a rootfs image. */
  pullImage(_name: string, _signal?: AbortSignal): Promise<void> {
    const unsupported = this.unsupported();
    return unsupported ? Promise.reject(unsupported) : Promise.resolve();
  }

  /** TODO (as in Go): check for a local rootfs image. */
  hasImage(_name: string, _signal?: AbortSignal): Promise<boolean> {
    const unsupported = this.unsupported();
    return unsupported ? Promise.reject(unsupported) : Promise.resolve(false);
  }

  close(): Promise<void> {
    for (const [id, instance] of this.instances) {
      if (instance.status === InstanceStatus.Running) {
        instance.status = InstanceStatus.Stopped;
      }
      rmSync(instance.socketPath, { force: true });
      this.instances.delete(id);
    }
    return Promise.resolve();
  }
}

/** Looks for the firecracker binary in the usual locations, then in `PATH`; `''` when missing. */
export function findFirecrackerBinary(): string {
  for (const location of ['/usr/local/bin/firecracker', '/usr/bin/firecracker', './firecracker']) {
    try {
      statSync(location);
      return location;
    } catch {
      // Not here.
    }
  }
  return lookPath('firecracker');
}

/** True when `/dev/kvm` exists and opens, and the firecracker binary was found. */
export function checkFirecrackerAvailable(binaryPath: string): boolean {
  try {
    statSync('/dev/kvm');
    closeSync(openSync('/dev/kvm', 'r'));
  } catch {
    return false;
  }
  return binaryPath !== '';
}

/**
 * `NewFirecrackerBackend`: detects KVM and the binary on Linux; throws `FIRECRACKER_UNSUPPORTED`
 * on other platforms.
 */
export function newFirecrackerBackend(
  socketPath = '',
  platform: NodeJS.Platform = process.platform,
): FirecrackerBackend {
  if (platform !== 'linux') {
    throw new Error(FIRECRACKER_UNSUPPORTED);
  }
  const binaryPath = findFirecrackerBinary();
  return new FirecrackerBackend({
    socketPath,
    binaryPath,
    available: checkFirecrackerAvailable(binaryPath),
    platform,
  });
}
