import { describe, expect, it } from 'vitest';
import { BackendType } from '@/runtime/backend';
import { RuntimeService, type BackendFactories } from '@/runtime/runtime.service';
import { MockBackend, newMockBackend } from '@test/runtime/mock-backend';

interface Setup {
  service: RuntimeService;
  docker: MockBackend;
  sandbox: MockBackend;
}

function setup(platform: NodeJS.Platform, dockerAvailable: boolean, platformAvailable: boolean): Setup {
  const docker = newMockBackend('docker', BackendType.Docker, dockerAvailable);
  const sandbox = newMockBackend('sandbox', BackendType.Sandbox, true);
  const factories: BackendFactories = {
    docker: () => Promise.resolve(docker),
    sandbox: () => sandbox,
    vz: () => {
      if (platform !== 'darwin') {
        throw new Error('VZ backend is only available on macOS');
      }
      return newMockBackend('vz', BackendType.VZ, platformAvailable);
    },
    firecracker: () => {
      if (platform !== 'linux') {
        throw new Error('Firecracker backend is only available on Linux with KVM support');
      }
      return newMockBackend('firecracker', BackendType.Firecracker, platformAvailable);
    },
  };
  const service = new RuntimeService();
  service.platform = platform;
  service.factories = factories;
  return { service, docker, sandbox };
}

describe('RuntimeService', () => {
  it('auto-selects docker over sandbox on Windows', async () => {
    const { service } = setup('win32', true, false);
    expect((await service.newBackend()).type()).toBe(BackendType.Docker);
  });

  it('falls back to sandbox without docker', async () => {
    const { service } = setup('win32', false, false);
    expect((await service.newBackend()).type()).toBe(BackendType.Sandbox);
  });

  it('prefers firecracker on Linux when available', async () => {
    const { service } = setup('linux', true, true);
    expect((await service.newBackend()).type()).toBe(BackendType.Firecracker);
  });

  it('prefers vz on macOS when available', async () => {
    const { service } = setup('darwin', true, true);
    expect((await service.newBackend()).type()).toBe(BackendType.VZ);
  });

  it('uses the --runtime backend and closes docker', async () => {
    const { service, docker } = setup('win32', true, false);
    expect((await service.newBackend('sandbox')).type()).toBe(BackendType.Sandbox);
    expect(docker.closed).toBe(true);
  });

  it('fails for an unavailable --runtime backend', async () => {
    const { service, sandbox } = setup('win32', true, false);
    await expect(service.newBackend('vz')).rejects.toThrow('runtime "vz" not available: backend "vz" not registered');
    expect(sandbox.closed).toBe(true);
  });

  it('lists available backends', async () => {
    expect(await setup('linux', true, true).service.listAvailableBackends()).toEqual([
      BackendType.Docker,
      BackendType.Sandbox,
      BackendType.Firecracker,
    ]);
    expect(await setup('win32', false, false).service.listAvailableBackends()).toEqual([BackendType.Sandbox]);
  });

  it('refuses a client without a runtime', async () => {
    await expect(new RuntimeService().newClientForRuntime(undefined)).rejects.toThrow('no container runtime available');
  });
});
