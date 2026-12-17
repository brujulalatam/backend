import { describe, expect, it } from 'vitest';
import { Config } from '@/config/config';
import { NetworkConfig } from '@/config/network';
import {
  Lifecycle,
  parseCpus,
  parseMemory,
  parsePortBinding,
  type ContainerInfo,
  type ContainerOptions,
  type LifecycleClient,
} from '@/container/lifecycle';

describe('Lifecycle', () => {
  it('TestLifecycleNew', () => {
    expect(new Lifecycle(null)).toBeDefined();
  });

  it('TestLifecycleCreateContainerConfig', () => {
    const { containerConfig, hostConfig } = new Lifecycle(null).createContainerConfig(
      new Config({ image: 'golang:1.22', workdir: '/workspace', env: ['DEBUG=true', 'PATH=/usr/local/go/bin'] }),
      'test-container',
    );
    expect(containerConfig.Image).toBe('golang:1.22');
    expect(containerConfig.WorkingDir).toBe('/workspace');
    expect(containerConfig.Env).toContain('DEBUG=true');
    expect(hostConfig).toBeDefined();
  });

  it('TestLifecycleCreateContainerConfigWithMounts', () => {
    const { hostConfig } = new Lifecycle(null).createContainerConfig(
      new Config({
        image: 'golang:1.22',
        workdir: '/workspace',
        mounts: [
          { source: '/home/user/project', target: '/workspace' },
          { source: '/home/user/.cache', target: '/cache', readOnly: true },
        ],
      }),
      'test-container',
    );
    expect(hostConfig.Binds).toEqual(['/home/user/project:/workspace', '/home/user/.cache:/cache:ro']);
  });

  it('TestLifecycleCreateContainerConfigWithPorts', () => {
    const { containerConfig, hostConfig } = new Lifecycle(null).createContainerConfig(
      new Config({ image: 'node:20', workdir: '/app', ports: ['3000:3000', '8080:80'] }),
      'test-container',
    );
    expect(containerConfig.ExposedPorts).toEqual({ '3000/tcp': {}, '80/tcp': {} });
    expect(hostConfig.PortBindings).toEqual({
      '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '3000' }],
      '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }],
    });
  });

  it('rejects an invalid port binding', () => {
    expect(() =>
      new Lifecycle(null).createContainerConfig(new Config({ image: 'node:20', ports: ['abc'] }), 'x'),
    ).toThrow('invalid port binding "abc": invalid port number: abc');
  });

  it('TestLifecycleCreateContainerConfigWithLabels', () => {
    const { containerConfig } = new Lifecycle(null).createContainerConfig(
      new Config({ image: 'golang:1.22', workdir: '/workspace' }),
      'test-container',
    );
    expect(containerConfig.Labels?.['drun.managed']).toBe('true');
  });

  it('TestLifecycleCreateContainerConfigWithResources', () => {
    const { hostConfig } = new Lifecycle(null).createContainerConfig(
      new Config({ image: 'golang:1.22', workdir: '/workspace', resources: { memory: '2g', cpus: '2', pids: 100 } }),
      'test-container',
    );
    expect(hostConfig.Memory).toBe(2 * 1024 * 1024 * 1024);
    expect(hostConfig.NanoCpus).toBe(2 * 1e9);
    expect(hostConfig.PidsLimit).toBe(100);
  });

  it('TestLifecycleCreateContainerConfigWithInit', () => {
    const { hostConfig } = new Lifecycle(null).createContainerConfig(
      new Config({ image: 'golang:1.22', workdir: '/workspace', process: { init: true } }),
      'test-container',
    );
    expect(hostConfig.Init).toBe(true);
  });

  it('TestLifecycleCreateContainerConfigWithHostNetwork', () => {
    const { hostConfig } = new Lifecycle(null).createContainerConfig(
      new Config({ image: 'golang:1.22', workdir: '/workspace', network: new NetworkConfig({ mode: 'host' }) }),
      'test-container',
    );
    expect(hostConfig.NetworkMode).toBe('host');
  });

  it('applies container options on create', async () => {
    const calls: unknown[][] = [];
    const client = {
      containerCreate: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve({ id: 'new-id' });
      },
    } as unknown as LifecycleClient;

    const id = await new Lifecycle(client).create(new Config({ image: 'alpine' }), 'name-1', {
      tty: true,
      interactive: true,
      remove: true,
      user: '1000',
      hostname: 'box',
    });
    expect(id).toBe('new-id');
    const [containerConfig, hostConfig, networking, name] = calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
      unknown,
      string,
    ];
    expect(containerConfig).toMatchObject({ Tty: true, OpenStdin: true, User: '1000', Hostname: 'box' });
    expect(hostConfig).toMatchObject({ AutoRemove: true });
    expect(networking).toEqual({});
    expect(name).toBe('name-1');
  });

  it('TestContainerOptionsStruct', () => {
    const opts: ContainerOptions = {};
    expect(opts.remove ?? false).toBe(false);
    expect(opts.detach ?? false).toBe(false);
    expect(opts.tty ?? false).toBe(false);
    expect(opts.interactive ?? false).toBe(false);
  });

  it('TestContainerOptionsAllFields', () => {
    const opts: ContainerOptions = {
      remove: true,
      detach: true,
      tty: true,
      interactive: true,
      user: '1000:1000',
      hostname: 'test-host',
    };
    expect(opts).toEqual({
      remove: true,
      detach: true,
      tty: true,
      interactive: true,
      user: '1000:1000',
      hostname: 'test-host',
    });
  });

  it('TestContainerInfoStruct', () => {
    const info: ContainerInfo = {
      id: 'abc123',
      name: 'test-container',
      image: 'golang:1.22',
      status: 'running',
      running: true,
    };
    expect(info.id).toBe('abc123');
    expect(info.name).toBe('test-container');
    expect(info.image).toBe('golang:1.22');
    expect(info.status).toBe('running');
    expect(info.running).toBe(true);
  });
});

describe('lifecycle parsers', () => {
  it('parses port bindings', () => {
    expect(parsePortBinding('8080')).toEqual({ hostIp: '', hostPort: 8080, containerPort: 8080, protocol: 'tcp' });
    expect(parsePortBinding('8080:80/udp')).toEqual({ hostIp: '', hostPort: 8080, containerPort: 80, protocol: 'udp' });
    expect(parsePortBinding('127.0.0.1:8080:80')).toEqual({
      hostIp: '127.0.0.1',
      hostPort: 8080,
      containerPort: 80,
      protocol: 'tcp',
    });
    expect(() => parsePortBinding('x:80')).toThrow('invalid host port: x');
    expect(() => parsePortBinding('80:y')).toThrow('invalid container port: y');
    expect(() => parsePortBinding('1:2:3:4')).toThrow('invalid port format: 1:2:3:4');
  });

  it('parses memory and CPU values', () => {
    expect(parseMemory('512m')).toBe(512 * 1024 * 1024);
    expect(parseMemory('1K')).toBe(1024);
    expect(parseMemory('100')).toBe(100);
    expect(parseMemory('')).toBe(0);
    expect(() => parseMemory('lots')).toThrow('invalid memory value: lots');
    expect(parseCpus('1.5')).toBe(1.5e9);
    expect(parseCpus('')).toBe(0);
    expect(() => parseCpus('two')).toThrow('invalid cpu value: two');
  });
});
