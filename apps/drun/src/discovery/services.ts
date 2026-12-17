import { wrapError } from '@/common/errors';
import type { ContainerSummary, DockerClient, Filters, NetworkSummary } from '@/runtime/docker-client';

export const ServiceSource = {
  Compose: 'compose',
  Manual: 'manual',
  Drun: 'drun',
  Unknown: 'unknown',
} as const;
export type ServiceSource = (typeof ServiceSource)[keyof typeof ServiceSource];

/** The Docker operations discovery uses (a subset of `DockerClient`). */
export type DiscoveryDockerClient = Pick<DockerClient, 'containerList' | 'networkList'>;

/** A published (or exposed) container port. */
export class PortMapping {
  hostIp = '';
  hostPort = 0;
  containerPort = 0;
  protocol = '';

  constructor(init: Partial<Pick<PortMapping, 'hostIp' | 'hostPort' | 'containerPort' | 'protocol'>> = {}) {
    Object.assign(this, init);
  }

  /** `host:container/proto`, or `container/proto` when the port is not published. */
  toString(): string {
    if (this.hostPort === 0) {
      return `${this.containerPort}/${this.protocol}`;
    }
    return `${this.hostPort}:${this.containerPort}/${this.protocol}`;
  }
}

type ServiceInfoInit = Partial<
  Pick<ServiceInfo, 'name' | 'containerId' | 'image' | 'status' | 'networks' | 'labels' | 'created'>
> & { ports?: Array<PortMapping | ConstructorParameters<typeof PortMapping>[0]> };

/** A container seen by discovery. `labels` is `undefined` where Go has a nil map. */
export class ServiceInfo {
  name = '';
  containerId = '';
  image = '';
  status = '';
  networks: string[] = [];
  ports: PortMapping[] = [];
  labels: Record<string, string> | undefined = undefined;
  created = '';

  constructor(init: ServiceInfoInit = {}) {
    const { ports, ...rest } = init;
    Object.assign(this, rest);
    if (ports) {
      this.ports = ports.map((port) => (port instanceof PortMapping ? port : new PortMapping(port)));
    }
  }

  isRunning(): boolean {
    return this.status === 'running';
  }

  /** `compose` (compose labels), `drun` (`com.drun.project`) or `manual`. */
  source(): ServiceSource {
    if (!this.labels) {
      return ServiceSource.Manual;
    }
    if (Object.prototype.hasOwnProperty.call(this.labels, 'com.docker.compose.project')) {
      return ServiceSource.Compose;
    }
    if (Object.prototype.hasOwnProperty.call(this.labels, 'com.drun.project')) {
      return ServiceSource.Drun;
    }
    return ServiceSource.Manual;
  }

  getLabel(key: string): string {
    if (!this.labels || !Object.prototype.hasOwnProperty.call(this.labels, key)) {
      return '';
    }
    return this.labels[key] ?? '';
  }

  composeProject(): string {
    return this.getLabel('com.docker.compose.project');
  }

  composeService(): string {
    return this.getLabel('com.docker.compose.service');
  }
}

/** A Docker network seen by discovery. */
export class NetworkInfo {
  id = '';
  name = '';
  driver = '';
  scope = '';
  internal = false;
  containers: string[] = [];
  labels: Record<string, string> | undefined = undefined;

  constructor(
    init: Partial<Pick<NetworkInfo, 'id' | 'name' | 'driver' | 'scope' | 'internal' | 'containers' | 'labels'>> = {},
  ) {
    Object.assign(this, init);
  }
}

export class DiscoveryResult {
  services: ServiceInfo[] = [];
  networks: NetworkInfo[] = [];

  addService(service: ServiceInfo): void {
    this.services.push(service);
  }

  addNetwork(network: NetworkInfo): void {
    this.networks.push(network);
  }

  getServicesByNetwork(networkName: string): ServiceInfo[] {
    return this.services.filter((service) => service.networks.includes(networkName));
  }

  getRunningServices(): ServiceInfo[] {
    return this.services.filter((service) => service.isRunning());
  }

  getServicesBySource(source: ServiceSource): ServiceInfo[] {
    return this.services.filter((service) => service.source() === source);
  }
}

/** Lists containers and networks from the Docker daemon. */
export class ServiceDiscovery {
  constructor(readonly client: DiscoveryDockerClient | null = null) {}

  /** Every container (running or not) and every network. */
  discover(signal?: AbortSignal): Promise<DiscoveryResult> {
    return this.collect(undefined, signal);
  }

  /** Containers and networks labelled with the compose project. */
  discoverByProject(project: string, signal?: AbortSignal): Promise<DiscoveryResult> {
    return this.collect({ label: [`com.docker.compose.project=${project}`] }, signal);
  }

  private async collect(filters: Filters | undefined, signal?: AbortSignal): Promise<DiscoveryResult> {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    const result = new DiscoveryResult();

    let containers: ContainerSummary[];
    try {
      containers = await this.client.containerList(filters ? { all: true, filters } : { all: true }, signal);
    } catch (err) {
      throw wrapError('failed to list containers', err);
    }
    for (const container of containers) {
      result.addService(containerToServiceInfo(container));
    }

    let networks: NetworkSummary[];
    try {
      networks = await this.client.networkList(filters ? { filters } : {}, signal);
    } catch (err) {
      throw wrapError('failed to list networks', err);
    }
    for (const network of networks) {
      result.addNetwork(networkToNetworkInfo(network));
    }
    return result;
  }
}

export function containerToServiceInfo(c: ContainerSummary): ServiceInfo {
  const firstName = c.Names?.[0] ?? '';
  return new ServiceInfo({
    name: firstName.startsWith('/') ? firstName.slice(1) : firstName,
    containerId: (c.Id ?? '').slice(0, 12),
    image: c.Image ?? '',
    status: c.State ?? '',
    networks: Object.keys(c.NetworkSettings?.Networks ?? {}),
    ports: (c.Ports ?? []).map(
      (p) =>
        new PortMapping({
          hostIp: p.IP ?? '',
          hostPort: p.PublicPort ?? 0,
          containerPort: p.PrivatePort ?? 0,
          protocol: p.Type ?? '',
        }),
    ),
    labels: c.Labels ?? undefined,
    created: String(c.Created ?? 0),
  });
}

export function networkToNetworkInfo(n: NetworkSummary): NetworkInfo {
  return new NetworkInfo({
    id: (n.Id ?? '').slice(0, 12),
    name: n.Name ?? '',
    driver: n.Driver ?? '',
    scope: n.Scope ?? '',
    internal: n.Internal ?? false,
    containers: Object.values(n.Containers ?? {}).map((container) => container.Name),
    labels: n.Labels ?? undefined,
  });
}

/** A connection string for the service's first published port (`''` when there is none). */
export function suggestConnectionString(info: ServiceInfo): string {
  const port = info.ports[0];
  if (!port || port.hostPort === 0) {
    return '';
  }
  return suggestConnectionStringForImage(info.image, 'localhost', port.hostPort);
}

/** A connection string for reaching the service by name from another container on `network`. */
export function suggestConnectionStringByNetwork(info: ServiceInfo, _network: string): string {
  const port = getDefaultPort(info.image);
  if (port === 0) {
    return '';
  }
  return suggestConnectionStringForImage(info.image, info.name, port);
}

function suggestConnectionStringForImage(image: string, host: string, port: number): string {
  const imageLower = image.toLowerCase();
  if (imageLower.includes('postgres')) {
    return `postgres://${host}:${port}/postgres`;
  }
  if (imageLower.includes('mysql') || imageLower.includes('mariadb')) {
    return `mysql://${host}:${port}`;
  }
  if (imageLower.includes('redis')) {
    return `redis://${host}:${port}`;
  }
  if (imageLower.includes('mongo')) {
    return `mongodb://${host}:${port}`;
  }
  if (imageLower.includes('nginx') || imageLower.includes('httpd')) {
    return `http://${host}:${port}`;
  }
  if (imageLower.includes('rabbitmq')) {
    return `amqp://${host}:${port}`;
  }
  if (imageLower.includes('kafka')) {
    return `${host}:${port}`;
  }
  if (imageLower.includes('elasticsearch')) {
    return `http://${host}:${port}`;
  }
  return `${host}:${port}`;
}

/** The well-known port of an image, or 0. */
export function getDefaultPort(image: string): number {
  const imageLower = image.toLowerCase();
  const defaults: Array<[string, number]> = [
    ['postgres', 5432],
    ['mysql', 3306],
    ['mariadb', 3306],
    ['redis', 6379],
    ['mongo', 27017],
    ['nginx', 80],
    ['httpd', 80],
    ['rabbitmq', 5672],
    ['kafka', 9092],
    ['elasticsearch', 9200],
  ];
  for (const [name, port] of defaults) {
    if (imageLower.includes(name)) {
      return port;
    }
  }
  return 0;
}
