import { describe, expect, it } from 'vitest';
import { BackendType } from '@/runtime/backend';
import { Registry } from '@/runtime/registry';
import { newMockBackend } from '@test/runtime/mock-backend';

describe('Registry', () => {
  it('starts empty', () => {
    const r = new Registry();
    expect(r.list()).toEqual([]);
  });

  it('registers a backend', () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    const b = r.get(BackendType.Docker);
    expect(b).toBeDefined();
    expect(b?.name()).toBe('docker');
  });

  it('unregisters a backend', () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    r.unregister(BackendType.Docker);
    expect(r.get(BackendType.Docker)).toBeUndefined();
  });

  it('gets registered backends only', () => {
    const r = new Registry();
    expect(r.get(BackendType.Docker)).toBeUndefined();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    expect(r.get(BackendType.Docker)).toBeDefined();
  });

  it('getOrError rejects unknown and unavailable backends', async () => {
    const r = new Registry();
    await expect(r.getOrError(BackendType.Docker)).rejects.toThrow('backend "docker" not registered');

    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, false));
    await expect(r.getOrError(BackendType.Docker)).rejects.toThrow('backend "docker" is not available on this system');

    r.unregister(BackendType.Docker);
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    await expect(r.getOrError(BackendType.Docker)).resolves.toBeDefined();
  });

  it('prefers the preferred backend', async () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    r.register(BackendType.Sandbox, newMockBackend('sandbox', BackendType.Sandbox, true));
    r.setPreferred(BackendType.Sandbox);
    expect((await r.autoSelect()).type()).toBe(BackendType.Sandbox);
  });

  it('falls back when the preferred backend is unavailable', async () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    r.register(BackendType.Sandbox, newMockBackend('sandbox', BackendType.Sandbox, false));
    r.setPreferred(BackendType.Sandbox);
    expect((await r.autoSelect()).type()).toBe(BackendType.Docker);
  });

  it('prefers docker over sandbox without a platform backend', async () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    r.register(BackendType.Sandbox, newMockBackend('sandbox', BackendType.Sandbox, true));
    expect((await r.autoSelect()).type()).toBe(BackendType.Docker);
  });

  it('fails without backends', async () => {
    await expect(new Registry().autoSelect()).rejects.toThrow('no available runtime backend found');
  });

  it('fails when every backend is unavailable', async () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, false));
    r.register(BackendType.Sandbox, newMockBackend('sandbox', BackendType.Sandbox, false));
    await expect(r.autoSelect()).rejects.toThrow('no available runtime backend found');
  });

  // Go gated these on GOOS; the TS registry takes the platform as a parameter, so both run everywhere.
  it('prefers firecracker on Linux', async () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    r.register(BackendType.Firecracker, newMockBackend('firecracker', BackendType.Firecracker, true));
    r.register(BackendType.Sandbox, newMockBackend('sandbox', BackendType.Sandbox, true));
    expect((await r.autoSelect(undefined, 'linux')).type()).toBe(BackendType.Firecracker);
  });

  it('prefers vz on macOS', async () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    r.register(BackendType.VZ, newMockBackend('vz', BackendType.VZ, true));
    r.register(BackendType.Sandbox, newMockBackend('sandbox', BackendType.Sandbox, true));
    expect((await r.autoSelect(undefined, 'darwin')).type()).toBe(BackendType.VZ);
  });

  it('lists registered backends', () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    r.register(BackendType.Sandbox, newMockBackend('sandbox', BackendType.Sandbox, false));
    expect(r.list()).toHaveLength(2);
  });

  it('lists available backends', async () => {
    const r = new Registry();
    r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
    r.register(BackendType.Sandbox, newMockBackend('sandbox', BackendType.Sandbox, false));
    expect(await r.listAvailable()).toEqual([BackendType.Docker]);
  });

  it('closes every backend', async () => {
    const r = new Registry();
    const docker = newMockBackend('docker', BackendType.Docker, true);
    const sandbox = newMockBackend('sandbox', BackendType.Sandbox, true);
    r.register(BackendType.Docker, docker);
    r.register(BackendType.Sandbox, sandbox);
    await r.close();
    expect(docker.closed).toBe(true);
    expect(sandbox.closed).toBe(true);
  });

  it('handles interleaved access', async () => {
    const r = new Registry();
    await Promise.all([
      (async () => {
        for (let i = 0; i < 100; i++) {
          r.register(BackendType.Docker, newMockBackend('docker', BackendType.Docker, true));
          await Promise.resolve();
        }
      })(),
      (async () => {
        for (let i = 0; i < 100; i++) {
          r.get(BackendType.Docker);
          await Promise.resolve();
        }
      })(),
      (async () => {
        for (let i = 0; i < 100; i++) {
          r.list();
          await Promise.resolve();
        }
      })(),
    ]);
    expect(r.list()).toEqual([BackendType.Docker]);
  });
});
