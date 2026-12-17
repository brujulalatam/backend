import { describe, expect, it } from 'vitest';
import { BackendType, InstanceStatus, type RuntimeBackend } from '@/runtime/backend';
import { FIRECRACKER_UNSUPPORTED, FirecrackerBackend, newFirecrackerBackend } from '@/runtime/firecracker/backend';

const isLinux = process.platform === 'linux';

/**
 * Go ran the lifecycle tests only on Linux hosts with KVM and the firecracker binary. The TS
 * backend takes the platform and availability as options, so the Linux code path is exercised on
 * every platform with a simulated available backend.
 */
function linuxBackend(): FirecrackerBackend {
  return new FirecrackerBackend({ platform: 'linux', available: true });
}

describe('FirecrackerBackend', () => {
  it('implements RuntimeBackend', () => {
    const b: RuntimeBackend = new FirecrackerBackend();
    expect(b).toBeDefined();
  });

  it('is named firecracker', () => {
    expect(new FirecrackerBackend().name()).toBe('firecracker');
  });

  it('has the firecracker type', () => {
    expect(new FirecrackerBackend().type()).toBe(BackendType.Firecracker);
  });

  it.skipIf(!isLinux)('creates a backend on Linux', async () => {
    const b = newFirecrackerBackend('');
    expect(b).toBeDefined();
    expect(typeof (await b.available())).toBe('boolean');
  });

  it.skipIf(isLinux)('fails to create a backend off Linux', () => {
    expect(() => newFirecrackerBackend('')).toThrow(FIRECRACKER_UNSUPPORTED);
  });

  it('fails to create a backend for a non-Linux platform', () => {
    expect(() => newFirecrackerBackend('', 'darwin')).toThrow(FIRECRACKER_UNSUPPORTED);
  });

  it.skipIf(isLinux)('is unavailable off Linux', async () => {
    expect(await new FirecrackerBackend().available()).toBe(false);
  });

  it('creates, inspects and removes an instance', async () => {
    const b = linuxBackend();
    const id = await b.create({ name: 'test-fc-instance' });
    const info = await b.inspect(id);
    expect(info.name).toBe('test-fc-instance');
    expect(info.status).toBe(InstanceStatus.Created);
    await b.remove(id);
    await expect(b.inspect(id)).rejects.toThrow();
  });

  it('starts and stops an instance', async () => {
    const b = linuxBackend();
    const id = await b.create({ name: 'test-fc-lifecycle' });
    await b.start(id);
    expect((await b.inspect(id)).status).toBe(InstanceStatus.Running);
    await b.stop(id, 5);
    expect((await b.inspect(id)).status).toBe(InstanceStatus.Stopped);
    await b.remove(id);
  });

  it('reports missing instances', async () => {
    const b = new FirecrackerBackend({ platform: 'linux' });
    await expect(b.inspect('nonexistent')).rejects.toThrow('instance "nonexistent" not found');
    await expect(b.start('nonexistent')).rejects.toThrow('instance "nonexistent" not found');
    await expect(b.stop('nonexistent', 5)).rejects.toThrow('instance "nonexistent" not found');
    await expect(b.remove('nonexistent')).rejects.toThrow('instance "nonexistent" not found');
  });

  it('closes with instances', async () => {
    const b = linuxBackend();
    await b.create({ name: 'test-fc-close' });
    await expect(b.close()).resolves.toBeUndefined();
  });

  it('refuses to create when unavailable', async () => {
    await expect(new FirecrackerBackend({ platform: 'linux' }).create({ name: 'x' })).rejects.toThrow(
      'Firecracker is not available',
    );
  });

  it('does not implement exec yet', async () => {
    const b = linuxBackend();
    const id = await b.create({ name: 'test-fc-exec' });
    await expect(b.exec(id, ['echo'])).rejects.toThrow('instance is not running');
    await b.start(id);
    await expect(b.exec(id, ['echo'])).rejects.toThrow('exec not yet implemented for Firecracker backend');
    await expect(b.execInteractive(id, ['sh'])).rejects.toThrow(
      'exec interactive not yet implemented for Firecracker backend',
    );
  });

  describe('stub on non-Linux platforms', () => {
    const stub = (): FirecrackerBackend => new FirecrackerBackend({ platform: 'darwin' });

    it('Name', () => expect(stub().name()).toBe('firecracker'));
    it('Type', () => expect(stub().type()).toBe(BackendType.Firecracker));
    it('Available', async () => expect(await stub().available()).toBe(false));
    it('Create', async () => expect(stub().create({ name: 'test' })).rejects.toThrow(FIRECRACKER_UNSUPPORTED));
    it('Start', async () => expect(stub().start('test-id')).rejects.toThrow(FIRECRACKER_UNSUPPORTED));
    it('Stop', async () => expect(stub().stop('test-id', 5)).rejects.toThrow(FIRECRACKER_UNSUPPORTED));
    it('Remove', async () => expect(stub().remove('test-id')).rejects.toThrow(FIRECRACKER_UNSUPPORTED));
    it('Inspect', async () => expect(stub().inspect('test-id')).rejects.toThrow(FIRECRACKER_UNSUPPORTED));
    it('Exec', async () => expect(stub().exec('test-id', ['echo', 'hello'])).rejects.toThrow(FIRECRACKER_UNSUPPORTED));
    it('ExecInteractive', async () =>
      expect(stub().execInteractive('test-id', ['sh'])).rejects.toThrow(FIRECRACKER_UNSUPPORTED));
    it('PullImage', async () => expect(stub().pullImage('alpine:latest')).rejects.toThrow(FIRECRACKER_UNSUPPORTED));
    it('HasImage', async () => expect(stub().hasImage('alpine:latest')).rejects.toThrow(FIRECRACKER_UNSUPPORTED));
    it('Close', async () => expect(stub().close()).resolves.toBeUndefined());
  });
});
