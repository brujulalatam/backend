import { describe, expect, it } from 'vitest';
import { BackendType, InstanceStatus, type RuntimeBackend } from '@/runtime/backend';
import { VZBackend, VZ_UNSUPPORTED, getMacOSVersion, newVZBackend, parseMacOSVersion } from '@/runtime/vz/backend';

const isDarwin = process.platform === 'darwin';

/**
 * Go ran the lifecycle tests only on macOS 11+. The TS backend takes the platform and
 * availability as options, so the macOS code path is exercised on every platform with a simulated
 * available backend.
 */
function darwinBackend(): VZBackend {
  return new VZBackend({ platform: 'darwin', available: true });
}

describe('VZBackend', () => {
  it('implements RuntimeBackend', () => {
    const b: RuntimeBackend = new VZBackend();
    expect(b).toBeDefined();
  });

  it('is named vz', () => {
    expect(new VZBackend().name()).toBe('vz');
  });

  it('has the vz type', () => {
    expect(new VZBackend().type()).toBe(BackendType.VZ);
  });

  it.skipIf(!isDarwin)('creates a backend on macOS', async () => {
    const b = newVZBackend();
    expect(typeof (await b.available())).toBe('boolean');
  });

  it.skipIf(isDarwin)('fails to create a backend off macOS', () => {
    expect(() => newVZBackend()).toThrow(VZ_UNSUPPORTED);
  });

  it('fails to create a backend for a non-macOS platform', () => {
    expect(() => newVZBackend('linux')).toThrow(VZ_UNSUPPORTED);
  });

  it.skipIf(!isDarwin)('checks availability on macOS', async () => {
    expect(typeof (await newVZBackend().available())).toBe('boolean');
  });

  it('creates, inspects and removes an instance', async () => {
    const b = darwinBackend();
    const id = await b.create({ name: 'test-vz-instance' });
    const info = await b.inspect(id);
    expect(info.name).toBe('test-vz-instance');
    expect(info.status).toBe(InstanceStatus.Created);
    await b.remove(id);
    await expect(b.inspect(id)).rejects.toThrow();
  });

  it('starts and stops an instance', async () => {
    const b = darwinBackend();
    const id = await b.create({ name: 'test-vz-lifecycle' });
    await b.start(id);
    expect((await b.inspect(id)).status).toBe(InstanceStatus.Running);
    await b.stop(id, 5);
    expect((await b.inspect(id)).status).toBe(InstanceStatus.Stopped);
    await b.remove(id);
  });

  it('reports missing instances', async () => {
    const b = new VZBackend({ platform: 'darwin' });
    await expect(b.inspect('nonexistent')).rejects.toThrow('instance "nonexistent" not found');
    await expect(b.start('nonexistent')).rejects.toThrow('instance "nonexistent" not found');
    await expect(b.stop('nonexistent', 5)).rejects.toThrow('instance "nonexistent" not found');
    await expect(b.remove('nonexistent')).rejects.toThrow('instance "nonexistent" not found');
  });

  it('closes with instances', async () => {
    const b = darwinBackend();
    await b.create({ name: 'test-vz-close' });
    await expect(b.close()).resolves.toBeUndefined();
  });

  it.skipIf(!isDarwin)('reads the macOS version', () => {
    expect(getMacOSVersion().major).toBeGreaterThanOrEqual(10);
  });

  it('parses sw_vers output', () => {
    expect(parseMacOSVersion('14.2.1\n')).toEqual({ major: 14, minor: 2, patch: 1 });
    expect(parseMacOSVersion('11.0')).toEqual({ major: 11, minor: 0, patch: 0 });
    expect(() => parseMacOSVersion('14')).toThrow('unexpected version format');
  });

  it('does not implement exec yet', async () => {
    const b = darwinBackend();
    const id = await b.create({ name: 'test-vz-exec' });
    await b.start(id);
    await expect(b.exec(id, ['echo', 'hello'])).rejects.toThrow('exec not yet implemented for VZ backend');
    await b.remove(id);
  });

  it('refuses exec on a stopped instance', async () => {
    const b = darwinBackend();
    const id = await b.create({ name: 'test-vz-exec-not-running' });
    await expect(b.exec(id, ['echo'])).rejects.toThrow('instance is not running');
    await b.remove(id);
  });

  it('refuses exec on a missing instance', async () => {
    await expect(darwinBackend().exec('nonexistent', ['echo'])).rejects.toThrow('instance "nonexistent" not found');
  });

  it('does not implement interactive exec yet', async () => {
    const b = darwinBackend();
    const id = await b.create({ name: 'test-vz-exec-interactive' });
    await b.start(id);
    await expect(b.execInteractive(id, ['sh'])).rejects.toThrow('exec interactive not yet implemented for VZ backend');
    await b.remove(id);
  });

  it('refuses interactive exec on a stopped instance', async () => {
    const b = darwinBackend();
    const id = await b.create({ name: 'test-vz-exec-int-not-running' });
    await expect(b.execInteractive(id, ['sh'])).rejects.toThrow('instance is not running');
    await b.remove(id);
  });

  it('refuses interactive exec on a missing instance', async () => {
    await expect(darwinBackend().execInteractive('nonexistent', ['sh'])).rejects.toThrow(
      'instance "nonexistent" not found',
    );
  });

  it('pulls images as a no-op', async () => {
    await expect(darwinBackend().pullImage('test-image')).resolves.toBeUndefined();
  });

  it('has no images yet', async () => {
    expect(await darwinBackend().hasImage('test-image')).toBe(false);
  });

  it('refuses to create when unavailable', async () => {
    await expect(new VZBackend({ platform: 'darwin', available: false }).create({ name: 'test' })).rejects.toThrow(
      'Virtualization.framework is not available',
    );
  });

  it('stops a created instance as a no-op', async () => {
    const b = darwinBackend();
    const id = await b.create({ name: 'test-vz-stop-stopped' });
    await expect(b.stop(id, 5)).resolves.toBeUndefined();
    await b.remove(id);
  });

  it('removes a running instance', async () => {
    const b = darwinBackend();
    const id = await b.create({ name: 'test-vz-remove-running' });
    await b.start(id);
    await b.remove(id);
    await expect(b.inspect(id)).rejects.toThrow();
  });

  it('copies labels on inspect', async () => {
    const b = darwinBackend();
    const id = await b.create({ name: 'test-vz-labels', labels: { app: 'test', version: '1.0' } });
    expect((await b.inspect(id)).labels?.app).toBe('test');
    await b.remove(id);
  });

  describe('stub on non-macOS platforms', () => {
    const stub = (): VZBackend => new VZBackend({ platform: 'linux' });

    it('Available', async () => expect(await stub().available()).toBe(false));
    it('Create', async () => expect(stub().create({ name: 'test' })).rejects.toThrow(VZ_UNSUPPORTED));
    it('Start', async () => expect(stub().start('test-id')).rejects.toThrow(VZ_UNSUPPORTED));
    it('Stop', async () => expect(stub().stop('test-id', 5)).rejects.toThrow(VZ_UNSUPPORTED));
    it('Remove', async () => expect(stub().remove('test-id')).rejects.toThrow(VZ_UNSUPPORTED));
    it('Inspect', async () => expect(stub().inspect('test-id')).rejects.toThrow(VZ_UNSUPPORTED));
    it('Exec', async () => expect(stub().exec('test-id', ['echo'])).rejects.toThrow(VZ_UNSUPPORTED));
    it('ExecInteractive', async () =>
      expect(stub().execInteractive('test-id', ['sh'])).rejects.toThrow(VZ_UNSUPPORTED));
    it('PullImage', async () => expect(stub().pullImage('x')).rejects.toThrow(VZ_UNSUPPORTED));
    it('HasImage', async () => expect(stub().hasImage('x')).rejects.toThrow(VZ_UNSUPPORTED));
    it('Close', async () => expect(stub().close()).resolves.toBeUndefined());
  });
});
