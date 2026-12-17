import { describe, expect, it } from 'vitest';
import {
  BackendType,
  InstanceStatus,
  type InstanceSpec,
  type Mount,
  type PortBinding,
  type ResourceLimits,
  type RuntimeBackend,
} from '@/runtime/backend';
import { MockBackend } from '@test/runtime/mock-backend';

describe('runtime backend types', () => {
  it('mockBackend implements RuntimeBackend', () => {
    const backend: RuntimeBackend = new MockBackend('docker', BackendType.Docker, true);
    expect(backend.name()).toBe('docker');
  });

  it.each([
    ['docker', BackendType.Docker],
    ['firecracker', BackendType.Firecracker],
    ['vz', BackendType.VZ],
    ['sandbox', BackendType.Sandbox],
  ])('BackendType constant %s', (expected, value) => {
    expect(value).toBe(expected);
  });

  it.each([
    [InstanceStatus.Created, 'created'],
    [InstanceStatus.Running, 'running'],
    [InstanceStatus.Paused, 'paused'],
    [InstanceStatus.Stopped, 'stopped'],
    [InstanceStatus.Dead, 'dead'],
    [InstanceStatus.Unknown, 'unknown'],
  ])('InstanceStatus constant %s', (value, expected) => {
    expect(value).toBe(expected);
  });

  it('InstanceSpec keeps its fields', () => {
    const spec: InstanceSpec = { name: 'test', image: 'alpine:latest', command: ['echo', 'hello'] };
    expect(spec.name).toBe('test');
    expect(spec.image).toBe('alpine:latest');
    expect(spec.command).toHaveLength(2);
  });

  it('ResourceLimits keeps its fields', () => {
    const limits: ResourceLimits = { cpuCores: 2.5, memoryMb: 1024, diskMb: 10240, maxPids: 100 };
    expect(limits.cpuCores).toBe(2.5);
    expect(limits.memoryMb).toBe(1024);
  });

  it('Mount keeps its fields', () => {
    const mount: Mount = { source: '/host/path', target: '/container/path', readOnly: true, type: 'bind' };
    expect(mount.source).toBe('/host/path');
    expect(mount.readOnly).toBe(true);
  });

  it('PortBinding keeps its fields', () => {
    const port: PortBinding = { hostIp: '127.0.0.1', hostPort: '8080', containerPort: '80', protocol: 'tcp' };
    expect(port.hostIp).toBe('127.0.0.1');
    expect(port.protocol).toBe('tcp');
  });
});
