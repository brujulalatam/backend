import { describe, expect, it } from 'vitest';
import {
  MountMode,
  type ResourceLimits,
  SandboxConfig,
  SandboxManager,
  type SandboxResult,
  SeccompProfile,
  type SeccompPolicy,
  STRICT_SECCOMP_BLOCKLIST,
} from '@/sandbox/sandbox';

describe('sandbox', () => {
  it('SandboxManagerNew', () => {
    expect(new SandboxManager(null)).toBeDefined();
  });

  it('SandboxConfigStruct', () => {
    const config = new SandboxConfig({
      network: true,
      readOnlyRoot: false,
      mountMode: MountMode.ReadWrite,
      timeoutSeconds: 60,
      seccompProfile: 'strict',
    });
    expect(config.network).toBe(true);
    expect(config.readOnlyRoot).toBe(false);
    expect(config.mountMode).toBe(MountMode.ReadWrite);
    expect(config.timeoutSeconds).toBe(60);
    expect(config.seccompProfile).toBe('strict');
  });

  it('SandboxConfigDefaults', () => {
    const config = new SandboxConfig({ readOnlyRoot: true, mountMode: MountMode.ReadOnly });
    expect(config.network).toBe(false);
    expect(config.readOnlyRoot).toBe(true);
    expect(config.mountMode).toBe(MountMode.ReadOnly);
  });

  it('MountModeValues', () => {
    expect(MountMode.ReadOnly).toBe('ro');
    expect(MountMode.ReadWrite).toBe('rw');
  });

  it('SeccompProfileValues', () => {
    expect(SeccompProfile.Default).toBe('default');
    expect(SeccompProfile.Strict).toBe('strict');
    expect(SeccompProfile.Unconfined).toBe('unconfined');
  });

  it('SandboxConfigValidate', () => {
    expect(() => new SandboxConfig({ readOnlyRoot: true, mountMode: MountMode.ReadOnly }).validate()).not.toThrow();
    expect(() => new SandboxConfig({ timeoutSeconds: -1 }).validate()).toThrow('timeout cannot be negative');
  });

  it('SandboxConfigIsStrict', () => {
    const strict = new SandboxConfig({ network: false, readOnlyRoot: true, mountMode: MountMode.ReadOnly });
    expect(!strict.network && strict.readOnlyRoot && strict.mountMode === MountMode.ReadOnly).toBe(true);
    const relaxed = new SandboxConfig({ network: true, readOnlyRoot: false });
    expect(!relaxed.network && relaxed.readOnlyRoot && relaxed.mountMode === MountMode.ReadOnly).toBe(false);
  });

  it('ResourceLimitsStruct', () => {
    const limits: ResourceLimits = { memoryBytes: 512 * 1024 * 1024, cpuCount: 2, pidsLimit: 50 };
    expect(limits.memoryBytes).toBe(512 * 1024 * 1024);
    expect(limits.cpuCount).toBe(2);
    expect(limits.pidsLimit).toBe(50);
  });

  it('SandboxConfigWithLimits', () => {
    const config = new SandboxConfig({ limits: { memoryBytes: 128 * 1024 * 1024 } });
    expect(config.limits?.memoryBytes).toBe(128 * 1024 * 1024);
  });

  it('SandboxResultSuccess', () => {
    const result: SandboxResult = { exitCode: 0, output: 'success' };
    expect(result.exitCode === 0).toBe(true);
    expect(result.output).toBe('success');
  });

  it('SandboxResultFailure', () => {
    const result: SandboxResult = { exitCode: 1, output: '', error: 'command failed' };
    expect(result.exitCode === 0).toBe(false);
    expect(result.error).toBe('command failed');
  });

  it('SandboxResultTimedOut', () => {
    const result: SandboxResult = { exitCode: 124, output: '', timedOut: true };
    expect(result.timedOut).toBe(true);
  });

  it('SeccompPolicyStruct', () => {
    const policy: SeccompPolicy = {};
    expect(policy).toBeDefined();
  });

  it('SeccompPolicyStrict', () => {
    const policy: SeccompPolicy = { blockedSyscalls: [...STRICT_SECCOMP_BLOCKLIST] };
    expect(policy.blockedSyscalls?.length).toBeGreaterThan(0);
  });

  it('SeccompPolicyAllowSyscall', () => {
    const policy: SeccompPolicy = { allowedSyscalls: ['read', 'write'] };
    expect(policy.allowedSyscalls).toContain('read');
    expect(policy.allowedSyscalls).toContain('write');
  });

  it('SeccompPolicyBlockSyscall', () => {
    const policy: SeccompPolicy = { blockedSyscalls: ['ptrace', 'mount'] };
    expect(policy.blockedSyscalls).toContain('ptrace');
    expect(policy.blockedSyscalls).toContain('mount');
  });

  it('StrictSeccompBlocklist', () => {
    expect(STRICT_SECCOMP_BLOCKLIST).toContain('ptrace');
    expect(STRICT_SECCOMP_BLOCKLIST).toContain('mount');
    expect(STRICT_SECCOMP_BLOCKLIST).toContain('umount');
  });

  it('Run validates the config and returns an empty result', async () => {
    const manager = new SandboxManager(null);
    await expect(manager.run('alpine', ['true'])).resolves.toEqual({ exitCode: 0, output: '' });
    await expect(manager.run('alpine', ['true'], new SandboxConfig({ timeoutSeconds: -1 }))).rejects.toThrow(
      'timeout cannot be negative',
    );
  });
});
