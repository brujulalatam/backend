import { describe, expect, it } from 'vitest';
import {
  BackendDocker,
  BackendFirecracker,
  BackendSandbox,
  BackendVZ,
  Registry,
  StatusRunning,
  newFirecrackerBackend,
  newRegistry,
  newSandboxBackend,
  newVZBackend,
} from '@/runtime/public';

describe('public runtime API', () => {
  it('re-exports the Go constant names', () => {
    expect([BackendDocker, BackendFirecracker, BackendVZ, BackendSandbox]).toEqual([
      'docker',
      'firecracker',
      'vz',
      'sandbox',
    ]);
    expect(StatusRunning).toBe('running');
  });

  it('creates a registry', () => {
    expect(newRegistry()).toBeInstanceOf(Registry);
  });

  it('creates a sandbox backend', async () => {
    const b = newSandboxBackend('');
    expect(b.name()).toBe('sandbox');
    expect(await b.available()).toBe(true);
  });

  it('rejects platform backends on other platforms', () => {
    expect(() => newVZBackend('linux')).toThrow('VZ backend is only available on macOS');
    expect(() => newFirecrackerBackend('', 'darwin')).toThrow('Firecracker backend is only available on Linux');
  });
});
