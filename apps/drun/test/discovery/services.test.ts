import { describe, expect, it } from 'vitest';
import {
  type DiscoveryDockerClient,
  DiscoveryResult,
  getDefaultPort,
  NetworkInfo,
  PortMapping,
  ServiceDiscovery,
  ServiceInfo,
  ServiceSource,
  suggestConnectionString,
  suggestConnectionStringByNetwork,
} from '@/discovery/services';
import type { ContainerSummary, Filters, NetworkSummary } from '@/runtime/docker-client';
import { integrationEnabled } from '@test/support/testutil';

describe('service discovery', () => {
  it('ServiceDiscoveryNew', () => {
    expect(new ServiceDiscovery(null)).toBeDefined();
  });

  it('ServiceInfoNew', () => {
    const info = new ServiceInfo({ name: 'postgres', containerId: 'abc123', image: 'postgres:15', status: 'running' });
    expect(info.name).toBe('postgres');
    expect(info.containerId).toBe('abc123');
    expect(info.image).toBe('postgres:15');
  });

  it('ServiceInfoIsRunning', () => {
    expect(new ServiceInfo({ status: 'running' }).isRunning()).toBe(true);
    expect(new ServiceInfo({ status: 'exited' }).isRunning()).toBe(false);
    expect(new ServiceInfo({ status: 'created' }).isRunning()).toBe(false);
  });

  it('ServiceSourceValues', () => {
    expect(ServiceSource.Compose).toBe('compose');
    expect(ServiceSource.Manual).toBe('manual');
    expect(ServiceSource.Drun).toBe('drun');
    expect(ServiceSource.Unknown).toBe('unknown');
  });

  it('ServiceInfoSource', () => {
    expect(
      new ServiceInfo({
        labels: { 'com.docker.compose.project': 'myproject', 'com.docker.compose.service': 'web' },
      }).source(),
    ).toBe(ServiceSource.Compose);
    expect(new ServiceInfo({ labels: { 'com.drun.project': 'myproject' } }).source()).toBe(ServiceSource.Drun);
    expect(new ServiceInfo({ labels: {} }).source()).toBe(ServiceSource.Manual);
    expect(new ServiceInfo().source()).toBe(ServiceSource.Manual);
  });

  it('ServiceInfoNetworks', () => {
    const info = new ServiceInfo({ networks: ['frontend', 'backend'] });
    expect(info.networks).toContain('frontend');
    expect(info.networks).toContain('backend');
  });

  it('ServiceInfoPorts', () => {
    const info = new ServiceInfo({
      ports: [
        { hostPort: 8080, containerPort: 80, protocol: 'tcp' },
        { hostPort: 443, containerPort: 443, protocol: 'tcp' },
      ],
    });
    expect(info.ports).toHaveLength(2);
    expect(info.ports[0]?.hostPort).toBe(8080);
    expect(info.ports[0]?.containerPort).toBe(80);
  });

  it('PortMappingString', () => {
    expect(new PortMapping({ hostPort: 8080, containerPort: 80, protocol: 'tcp' }).toString()).toBe('8080:80/tcp');
  });

  it('PortMappingStringNoHost', () => {
    expect(new PortMapping({ containerPort: 80, protocol: 'tcp' }).toString()).toBe('80/tcp');
  });

  it.each([
    ['postgres', 'postgres:15', 5432, 5432, 'postgres://localhost:5432/postgres'],
    ['mysql', 'mysql:8', 3306, 3306, 'mysql://localhost:3306'],
    ['redis', 'redis:alpine', 6379, 6379, 'redis://localhost:6379'],
    ['mongodb', 'mongo:6', 27017, 27017, 'mongodb://localhost:27017'],
    ['nginx', 'nginx:latest', 8080, 80, 'http://localhost:8080'],
    ['unknown', 'myapp:latest', 9000, 9000, 'localhost:9000'],
  ])('SuggestConnectionString %s', (name, image, hostPort, containerPort, expected) => {
    const info = new ServiceInfo({ name, image, ports: [{ hostPort, containerPort, protocol: 'tcp' }] });
    expect(suggestConnectionString(info)).toBe(expected);
  });

  it('SuggestConnectionStringNoPorts', () => {
    expect(suggestConnectionString(new ServiceInfo({ name: 'db', image: 'postgres:15', ports: [] }))).toBe('');
  });

  it('SuggestConnectionStringByNetwork', () => {
    const info = new ServiceInfo({ name: 'db', image: 'postgres:15', networks: ['myproject_default'] });
    expect(suggestConnectionStringByNetwork(info, 'myproject_default')).toBe('postgres://db:5432/postgres');
    expect(suggestConnectionStringByNetwork(new ServiceInfo({ name: 'x', image: 'myapp' }), 'n')).toBe('');
  });

  it('Default ports and unpublished ports', () => {
    expect(getDefaultPort('bitnami/kafka')).toBe(9092);
    expect(getDefaultPort('MariaDB:11')).toBe(3306);
    expect(getDefaultPort('busybox')).toBe(0);
    const unpublished = new ServiceInfo({ image: 'redis', ports: [{ containerPort: 6379, protocol: 'tcp' }] });
    expect(suggestConnectionString(unpublished)).toBe('');
  });

  it('NetworkInfoNew', () => {
    const info = new NetworkInfo({ id: 'abc123', name: 'mynetwork', driver: 'bridge' });
    expect(info.id).toBe('abc123');
    expect(info.name).toBe('mynetwork');
    expect(info.driver).toBe('bridge');
  });

  it('NetworkInfoContainers', () => {
    const info = new NetworkInfo({ name: 'mynetwork', containers: ['container1', 'container2'] });
    expect(info.containers).toHaveLength(2);
    expect(info.containers).toContain('container1');
  });

  it('DiscoveryResultNew', () => {
    const result = new DiscoveryResult();
    expect(result.services).toEqual([]);
    expect(result.networks).toEqual([]);
  });

  it('DiscoveryResultAddService', () => {
    const result = new DiscoveryResult();
    result.addService(new ServiceInfo({ name: 'web', image: 'nginx' }));
    expect(result.services).toHaveLength(1);
    expect(result.services[0]?.name).toBe('web');
  });

  it('DiscoveryResultAddNetwork', () => {
    const result = new DiscoveryResult();
    result.addNetwork(new NetworkInfo({ name: 'frontend', driver: 'bridge' }));
    expect(result.networks).toHaveLength(1);
    expect(result.networks[0]?.name).toBe('frontend');
  });

  it('DiscoveryResultGetServicesByNetwork', () => {
    const result = new DiscoveryResult();
    result.addService(new ServiceInfo({ name: 'web', networks: ['frontend', 'backend'] }));
    result.addService(new ServiceInfo({ name: 'api', networks: ['backend'] }));
    result.addService(new ServiceInfo({ name: 'db', networks: ['backend'] }));
    expect(result.getServicesByNetwork('frontend')).toHaveLength(1);
    expect(result.getServicesByNetwork('backend')).toHaveLength(3);
  });

  it('DiscoveryResultGetRunningServices', () => {
    const result = new DiscoveryResult();
    result.addService(new ServiceInfo({ name: 'web', status: 'running' }));
    result.addService(new ServiceInfo({ name: 'worker', status: 'exited' }));
    result.addService(new ServiceInfo({ name: 'db', status: 'running' }));
    expect(result.getRunningServices()).toHaveLength(2);
  });

  it('DiscoveryResultGetComposeServices', () => {
    const result = new DiscoveryResult();
    result.addService(new ServiceInfo({ name: 'web', labels: { 'com.docker.compose.project': 'myproject' } }));
    result.addService(new ServiceInfo({ name: 'manual', labels: {} }));
    const compose = result.getServicesBySource(ServiceSource.Compose);
    expect(compose).toHaveLength(1);
    expect(compose[0]?.name).toBe('web');
  });

  it('ServiceInfoGetLabel', () => {
    const info = new ServiceInfo({ labels: { app: 'myapp', version: '1.0' } });
    expect(info.getLabel('app')).toBe('myapp');
    expect(info.getLabel('version')).toBe('1.0');
    expect(info.getLabel('nonexistent')).toBe('');
  });

  it('ServiceInfoComposeProject', () => {
    const info = new ServiceInfo({
      labels: { 'com.docker.compose.project': 'myproject', 'com.docker.compose.service': 'web' },
    });
    expect(info.composeProject()).toBe('myproject');
    expect(info.composeService()).toBe('web');
  });

  it('ServiceInfoComposeProjectEmpty', () => {
    const info = new ServiceInfo({ labels: {} });
    expect(info.composeProject()).toBe('');
    expect(info.composeService()).toBe('');
  });

  describe('with a fake Docker client', () => {
    const containers = [
      {
        Id: '0123456789abcdef0123',
        Names: ['/web'],
        Image: 'nginx:latest',
        State: 'running',
        Created: 1700000000,
        Ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }],
        Labels: { 'com.docker.compose.project': 'shop' },
        NetworkSettings: { Networks: { shop_default: {} } },
      },
    ] as unknown as ContainerSummary[];
    const networks = [
      {
        Id: 'fedcba9876543210fedc',
        Name: 'shop_default',
        Driver: 'bridge',
        Scope: 'local',
        Internal: false,
        Containers: { abc: { Name: 'web' } },
        Labels: { 'com.docker.compose.project': 'shop' },
      },
    ] as unknown as NetworkSummary[];

    function fake(calls: Array<{ op: string; filters?: Filters; all?: boolean }>): DiscoveryDockerClient {
      return {
        containerList: (options = {}) => {
          calls.push({ op: 'containers', filters: options.filters, all: options.all });
          return Promise.resolve(containers);
        },
        networkList: (options = {}) => {
          calls.push({ op: 'networks', filters: options.filters });
          return Promise.resolve(networks);
        },
      };
    }

    it('requires a client', async () => {
      await expect(new ServiceDiscovery(null).discover()).rejects.toThrow('no Docker client available');
      await expect(new ServiceDiscovery(null).discoverByProject('p')).rejects.toThrow('no Docker client available');
    });

    it('maps containers and networks', async () => {
      const calls: Array<{ op: string; filters?: Filters; all?: boolean }> = [];
      const result = await new ServiceDiscovery(fake(calls)).discover();
      expect(calls).toEqual([
        { op: 'containers', filters: undefined, all: true },
        { op: 'networks', filters: undefined },
      ]);
      const web = result.services[0];
      expect(web?.name).toBe('web');
      expect(web?.containerId).toBe('0123456789ab');
      expect(web?.networks).toEqual(['shop_default']);
      expect(web?.ports[0]?.toString()).toBe('8080:80/tcp');
      expect(web?.ports[0]?.hostIp).toBe('0.0.0.0');
      expect(web?.created).toBe('1700000000');
      expect(web?.source()).toBe(ServiceSource.Compose);
      expect(result.networks[0]).toMatchObject({ id: 'fedcba987654', name: 'shop_default', containers: ['web'] });
    });

    it('filters by compose project', async () => {
      const calls: Array<{ op: string; filters?: Filters; all?: boolean }> = [];
      await new ServiceDiscovery(fake(calls)).discoverByProject('shop');
      const filters = { label: ['com.docker.compose.project=shop'] };
      expect(calls).toEqual([
        { op: 'containers', filters, all: true },
        { op: 'networks', filters },
      ]);
    });

    it('wraps Docker errors', async () => {
      const failing: DiscoveryDockerClient = {
        containerList: () => Promise.reject(new Error('boom')),
        networkList: () => Promise.resolve([]),
      };
      await expect(new ServiceDiscovery(failing).discover()).rejects.toThrow('failed to list containers: boom');
    });
  });

  describe.skipIf(!integrationEnabled)('against the Docker daemon', () => {
    it('discovers containers and networks', async () => {
      const { DockerClient } = await import('@/runtime/docker-client');
      const result = await new ServiceDiscovery(DockerClient.create()).discover();
      expect(result.networks.some((n) => n.name === 'bridge')).toBe(true);
    });
  });
});
