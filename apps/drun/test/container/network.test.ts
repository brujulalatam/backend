import { describe, expect, it } from 'vitest';
import { DockerApiError } from '@/runtime/docker-client';
import {
  NetworkManager,
  NetworkMode,
  parseNetworkMode,
  type JoinOptions,
  type NetworkClient,
  type NetworkInfo,
  type NetworkOptions,
} from '@/container/network';

describe('NetworkManager', () => {
  it('TestNetworkManagerNew', () => {
    expect(new NetworkManager(null)).toBeDefined();
  });

  it('TestNetworkNameGeneration', () => {
    const name = new NetworkManager(null).generateName('myproject');
    expect(name).toContain('drun-');
    expect(name).toContain('myproject');
  });

  it('TestNetworkNameGenerationConsistent', () => {
    const nm = new NetworkManager(null);
    expect(nm.generateName('myproject')).toBe(nm.generateName('myproject'));
  });

  it('TestNetworkNameGenerationDifferent', () => {
    const nm = new NetworkManager(null);
    expect(nm.generateName('project1')).not.toBe(nm.generateName('project2'));
  });

  it('TestNetworkLabels', () => {
    const labels = new NetworkManager(null).generateLabels('myproject');
    expect(labels['drun.managed']).toBe('true');
    expect(labels['drun.project']).toBe('myproject');
  });

  it('TestNetworkOptionsStruct', () => {
    const opts: NetworkOptions = { driver: 'bridge' };
    expect(opts.driver).toBe('bridge');
    expect(opts.internal ?? false).toBe(false);
    expect(opts.attachable ?? false).toBe(false);
  });

  it('TestNetworkOptionsAllFields', () => {
    const opts: NetworkOptions = {
      driver: 'overlay',
      internal: true,
      attachable: true,
      subnet: '172.20.0.0/16',
      gateway: '172.20.0.1',
    };
    expect(opts.driver).toBe('overlay');
    expect(opts.internal).toBe(true);
    expect(opts.attachable).toBe(true);
    expect(opts.subnet).toBe('172.20.0.0/16');
    expect(opts.gateway).toBe('172.20.0.1');
  });

  it('TestNetworkInfoStruct', () => {
    const info: NetworkInfo = {
      id: 'abc123',
      name: 'drun-myproject',
      driver: 'bridge',
      scope: 'local',
      internal: false,
      attachable: false,
    };
    expect(info.id).toBe('abc123');
    expect(info.name).toBe('drun-myproject');
    expect(info.driver).toBe('bridge');
    expect(info.scope).toBe('local');
  });

  it('TestJoinOptionsStruct', () => {
    const opts: JoinOptions = {};
    expect(opts.aliases ?? []).toHaveLength(0);
    expect(opts.ipv4Address ?? '').toBe('');
  });

  it('TestJoinOptionsAllFields', () => {
    const opts: JoinOptions = { aliases: ['api', 'backend'], ipv4Address: '172.20.0.10' };
    expect(opts.aliases).toHaveLength(2);
    expect(opts.aliases).toContain('api');
    expect(opts.aliases).toContain('backend');
    expect(opts.ipv4Address).toBe('172.20.0.10');
  });

  it('creates a network with IPAM settings and reports existence', async () => {
    const created: unknown[] = [];
    const client = {
      networkCreate: (name: string, opts: unknown) => {
        created.push([name, opts]);
        return Promise.resolve({ id: 'net-1' });
      },
      networkInspect: (id: string) =>
        id === 'missing'
          ? Promise.reject(new DockerApiError('Error response from daemon: network missing not found', 404))
          : Promise.resolve({ Id: 'net-1', Name: id, Driver: 'bridge', Scope: 'local', Containers: { c1: {} } }),
    } as unknown as NetworkClient;
    const nm = new NetworkManager(client);

    expect(await nm.create('drun-x', { driver: 'bridge', subnet: '10.0.0.0/24', gateway: '10.0.0.1' })).toBe('net-1');
    expect(created[0]).toEqual([
      'drun-x',
      {
        Driver: 'bridge',
        Internal: false,
        Attachable: false,
        Labels: undefined,
        IPAM: { Config: [{ Subnet: '10.0.0.0/24', Gateway: '10.0.0.1' }] },
      },
    ]);
    expect(await nm.exists('missing')).toBe(false);
    expect(await nm.exists('drun-x')).toBe(true);
    expect((await nm.inspect('drun-x')).containers).toEqual(['c1']);
    expect(await nm.ensureNetwork('drun-x')).toBe('net-1');
  });
});

describe('parseNetworkMode', () => {
  it.each([
    ['bridge', NetworkMode.Bridge],
    ['host', NetworkMode.Host],
    ['none', NetworkMode.None],
    ['', NetworkMode.Bridge],
    ['container:abc123', NetworkMode.Container],
  ] as const)('TestParseNetworkMode %s', (input, expected) => {
    expect(parseNetworkMode(input)).toBe(expected);
  });

  it('TestNetworkModeValues', () => {
    expect(NetworkMode.Bridge).toBe('bridge');
    expect(NetworkMode.Host).toBe('host');
    expect(NetworkMode.None).toBe('none');
    expect(NetworkMode.Container).toBe('container');
  });

  it('TestNetworkModeBridgeCheck / HostCheck / PortMapping', () => {
    const modes: NetworkMode[] = [NetworkMode.Bridge, NetworkMode.Host, NetworkMode.None];
    expect(modes.filter((mode) => mode === NetworkMode.Bridge)).toEqual(['bridge']);
    expect(modes.filter((mode) => mode === NetworkMode.Host)).toEqual(['host']);
  });
});
