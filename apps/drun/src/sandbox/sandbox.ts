import type { DockerClient } from '@/runtime/docker-client';

export const MountMode = {
  ReadOnly: 'ro',
  ReadWrite: 'rw',
} as const;
export type MountMode = (typeof MountMode)[keyof typeof MountMode];

export const SeccompProfile = {
  Default: 'default',
  Strict: 'strict',
  Unconfined: 'unconfined',
} as const;
export type SeccompProfile = (typeof SeccompProfile)[keyof typeof SeccompProfile];

/** Resource limits of a sandboxed run. */
export interface ResourceLimits {
  memoryBytes?: number;
  cpuCount?: number;
  pidsLimit?: number;
}

/** Options of a sandboxed run (`sandbox.SandboxConfig`). */
export class SandboxConfig {
  network = false;
  readOnlyRoot = false;
  mountMode: MountMode | '' = '';
  timeoutSeconds = 0;
  seccompProfile = '';
  limits?: ResourceLimits;

  constructor(init: Partial<Omit<SandboxConfig, 'validate'>> = {}) {
    Object.assign(this, init);
  }

  validate(): void {
    if (this.timeoutSeconds < 0) {
      throw new Error('timeout cannot be negative');
    }
  }
}

/** Result of a sandboxed run. */
export interface SandboxResult {
  exitCode: number;
  output: string;
  error?: string;
  timedOut?: boolean;
}

/** Syscall allow and block lists. */
export interface SeccompPolicy {
  allowedSyscalls?: string[];
  blockedSyscalls?: string[];
}

export const STRICT_SECCOMP_BLOCKLIST: readonly string[] = [
  'ptrace',
  'mount',
  'umount',
  'umount2',
  'pivot_root',
  'chroot',
  'setns',
  'unshare',
  'clone',
  'reboot',
  'kexec_load',
  'init_module',
  'delete_module',
];

/** Runs commands in locked-down containers. Like the Go code, `run` is a stub that validates only. */
export class SandboxManager {
  constructor(readonly client: DockerClient | null = null) {}

  run(_image: string, _cmd: string[], config?: SandboxConfig | null, _signal?: AbortSignal): Promise<SandboxResult> {
    const effective =
      config ??
      new SandboxConfig({
        network: false,
        readOnlyRoot: true,
        mountMode: MountMode.ReadOnly,
        timeoutSeconds: 30,
        seccompProfile: SeccompProfile.Default,
        limits: { memoryBytes: 256 * 1024 * 1024, cpuCount: 1, pidsLimit: 100 },
      });
    try {
      effective.validate();
    } catch (err) {
      return Promise.reject(err as Error);
    }
    return Promise.resolve({ exitCode: 0, output: '' });
  }
}
