import { describe, expect, it } from 'vitest';
import { Display, DisplayOptions, TableBuilder } from '@/discovery/display';
import { DiscoveryResult, NetworkInfo, PortMapping, ServiceInfo, ServiceSource } from '@/discovery/services';

describe('discovery display', () => {
  it('DisplayNew', () => {
    expect(new Display()).toBeDefined();
  });

  it('FormatContainers', () => {
    const output = new Display().formatContainers([
      new ServiceInfo({
        name: 'web',
        containerId: 'abc123456789',
        image: 'nginx:latest',
        status: 'running',
        ports: [{ hostPort: 8080, containerPort: 80, protocol: 'tcp' }],
      }),
      new ServiceInfo({
        name: 'db',
        containerId: 'def456789012',
        image: 'postgres:15',
        status: 'running',
        ports: [{ hostPort: 5432, containerPort: 5432, protocol: 'tcp' }],
      }),
    ]);
    for (const text of ['web', 'db', 'nginx:latest', 'postgres:15', 'running']) {
      expect(output).toContain(text);
    }
    expect(output).toBe(
      'NAME  IMAGE         STATUS   PORTS        \n' +
        'web   nginx:latest  running  8080:80/tcp  \n' +
        'db    postgres:15   running  5432:5432/tcp\n',
    );
  });

  it('FormatContainersEmpty', () => {
    expect(new Display().formatContainers([])).toContain('No containers found');
  });

  it('FormatNetworks', () => {
    const output = new Display().formatNetworks([
      new NetworkInfo({
        id: 'net123456789',
        name: 'frontend',
        driver: 'bridge',
        scope: 'local',
        containers: ['web', 'api'],
      }),
      new NetworkInfo({
        id: 'net234567890',
        name: 'backend',
        driver: 'bridge',
        scope: 'local',
        internal: true,
        containers: ['api', 'db'],
      }),
    ]);
    expect(output).toContain('frontend');
    expect(output).toContain('backend');
    expect(output).toContain('bridge');
    expect(output).toBe(
      'NAME      DRIVER  SCOPE  CONTAINERS\n' +
        'frontend  bridge  local  web, api  \n' +
        'backend   bridge  local  api, db   \n',
    );
  });

  it('FormatNetworksEmpty', () => {
    expect(new Display().formatNetworks([])).toContain('No networks found');
  });

  it('FormatServices', () => {
    const output = new Display().formatServices([
      new ServiceInfo({
        name: 'db',
        image: 'postgres:15',
        status: 'running',
        ports: [{ hostPort: 5432, containerPort: 5432, protocol: 'tcp' }],
        labels: { 'com.docker.compose.project': 'myproject' },
      }),
      new ServiceInfo({
        name: 'redis',
        image: 'redis:alpine',
        status: 'running',
        ports: [{ hostPort: 6379, containerPort: 6379, protocol: 'tcp' }],
      }),
    ]);
    expect(output).toContain('db');
    expect(output).toContain('redis');
    expect(output).toContain('postgres');
    expect(output).toContain('redis://localhost:6379');
  });

  it('FormatServicesWithSuggestions', () => {
    const output = new Display().formatServices([
      new ServiceInfo({
        name: 'db',
        image: 'postgres:15',
        status: 'running',
        ports: [{ hostPort: 5432, containerPort: 5432, protocol: 'tcp' }],
      }),
    ]);
    expect(output).toContain('postgres://localhost:5432');
  });

  it('FormatServicesEmpty', () => {
    expect(new Display().formatServices([])).toContain('No services found');
  });

  it('FormatDiscoveryResult', () => {
    const result = new DiscoveryResult();
    result.addService(new ServiceInfo({ name: 'web', image: 'nginx:latest', status: 'running' }));
    result.addNetwork(new NetworkInfo({ name: 'frontend', driver: 'bridge' }));
    const output = new Display().formatDiscoveryResult(result);
    for (const text of ['Containers', 'Networks', 'web', 'frontend']) {
      expect(output).toContain(text);
    }
    expect(output).toBe(
      '=== Containers ===\n' +
        'NAME  IMAGE         STATUS   PORTS\n' +
        'web   nginx:latest  running  -    \n' +
        '\n=== Networks ===\n' +
        'NAME      DRIVER  SCOPE  CONTAINERS\n' +
        'frontend  bridge         -         \n',
    );
  });

  it('FormatPortMappings', () => {
    const output = new Display().formatPortMappings([
      new PortMapping({ hostPort: 8080, containerPort: 80, protocol: 'tcp' }),
      new PortMapping({ hostPort: 443, containerPort: 443, protocol: 'tcp' }),
    ]);
    expect(output).toContain('8080:80/tcp');
    expect(output).toContain('443:443/tcp');
  });

  it('FormatPortMappingsEmpty', () => {
    expect(new Display().formatPortMappings([])).toBe('-');
  });

  it('FormatStatus', () => {
    const d = new Display();
    expect(d.formatStatus('running')).toBe('running');
    expect(d.formatStatus('exited')).toBe('exited');
    expect(d.formatStatus('created')).toBe('created');
  });

  it('FormatSource', () => {
    const d = new Display();
    expect(d.formatSource(ServiceSource.Compose)).toBe('compose');
    expect(d.formatSource(ServiceSource.Manual)).toBe('manual');
    expect(d.formatSource(ServiceSource.Drun)).toBe('drun');
  });

  it('TableBuilder', () => {
    const tb = new TableBuilder();
    tb.addHeader('NAME', 'IMAGE', 'STATUS');
    tb.addRow('web', 'nginx', 'running');
    tb.addRow('db', 'postgres:15', 'running');
    const output = tb.toString();
    for (const text of ['NAME', 'IMAGE', 'STATUS', 'web', 'postgres:15']) {
      expect(output).toContain(text);
    }
  });

  it('TableBuilderAlignment', () => {
    const tb = new TableBuilder();
    tb.addHeader('NAME', 'IMAGE');
    tb.addRow('web', 'nginx');
    tb.addRow('database', 'postgres:15-alpine');
    const lines = tb.toString().trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines[0]).toBe('NAME      IMAGE             ');
    expect(lines[1]).toBe('web       nginx             ');
  });

  it('TableBuilderEmpty', () => {
    expect(new TableBuilder().toString().trim()).toBe('');
  });

  it('TableBuilder pads by UTF-8 byte length like Go', () => {
    const tb = new TableBuilder();
    tb.addHeader('A', 'B');
    tb.addRow('ñ', 'x');
    tb.addRow('ab', 'y');
    expect(tb.toString()).toBe('A   B\nñ  x\nab  y\n');
  });

  it('FormatNetworkContainers', () => {
    const output = new Display().formatNetworkContainers(['web', 'api', 'db']);
    expect(output).toContain('web');
    expect(output).toContain('api');
    expect(output).toContain('db');
  });

  it('FormatNetworkContainersEmpty', () => {
    expect(new Display().formatNetworkContainers([])).toBe('-');
  });

  it('FormatNetworkContainersMany', () => {
    const output = new Display().formatNetworkContainers(['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
    expect(output.length).toBeGreaterThan(0);
    expect(output).toBe('c1, c2, c3, c4, c5 (+1 more)');
  });

  it('DisplayOptions', () => {
    const opts = new DisplayOptions();
    expect(opts.quiet).toBe(false);
    expect(opts.wide).toBe(false);
  });

  it('DisplayOptionsWithQuiet', () => {
    expect(new DisplayOptions().withQuiet(true).quiet).toBe(true);
  });

  it('DisplayOptionsWithWide', () => {
    expect(new DisplayOptions().withWide(true).wide).toBe(true);
  });

  it('FormatContainersQuiet', () => {
    const d = new Display();
    d.options = new DisplayOptions().withQuiet(true);
    const output = d.formatContainers([
      new ServiceInfo({ containerId: 'abc123456789' }),
      new ServiceInfo({ containerId: 'def456789012' }),
    ]);
    expect(output.trim().split('\n')).toHaveLength(2);
    expect(output).toContain('abc123456789');
    expect(output).toContain('def456789012');
  });

  it('Service and network details', () => {
    const d = new Display();
    expect(
      d.formatServiceDetails(
        new ServiceInfo({
          name: 'db',
          containerId: 'abc',
          image: 'postgres:15',
          status: 'running',
          networks: ['n1', 'n2'],
          ports: [{ hostPort: 5432, containerPort: 5432, protocol: 'tcp' }],
          labels: { 'com.drun.project': 'p' },
        }),
      ),
    ).toBe(
      'Name: db\nContainer ID: abc\nImage: postgres:15\nStatus: running\nSource: drun\n' +
        'Networks: n1, n2\nPorts: 5432:5432/tcp\nConnection: postgres://localhost:5432/postgres\n',
    );
    expect(
      d.formatNetworkDetails(
        new NetworkInfo({ name: 'n', id: 'i', driver: 'bridge', scope: 'local', internal: true, containers: ['a'] }),
      ),
    ).toBe('Name: n\nID: i\nDriver: bridge\nScope: local\nInternal: yes\nContainers: a\n');
  });
});
