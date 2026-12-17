import type { DockerClient, EndpointSettings, NetworkCreateOptions } from '@/runtime/docker-client';
import { isErrNotFound } from '@/runtime/docker-client';
import { wrapError } from '@/common/errors';

/** Docker network mode of a container. */
export const NetworkMode = {
  Bridge: 'bridge',
  Host: 'host',
  None: 'none',
  Container: 'container',
} as const;
export type NetworkMode = (typeof NetworkMode)[keyof typeof NetworkMode];

/** Maps a mode string (case-insensitive; `container:<id>` → container) to a mode; defaults to bridge. */
export function parseNetworkMode(s: string): NetworkMode {
  switch (s.toLowerCase()) {
    case 'host':
      return NetworkMode.Host;
    case 'none':
      return NetworkMode.None;
    case '':
      return NetworkMode.Bridge;
    default:
      return s.startsWith('container:') ? NetworkMode.Container : NetworkMode.Bridge;
  }
}

/** The Docker operations network management needs. */
export type NetworkClient = Pick<
  DockerClient,
  'networkCreate' | 'networkRemove' | 'networkInspect' | 'networkConnect' | 'networkDisconnect' | 'networkList'
>;

export interface NetworkOptions {
  driver?: string;
  internal?: boolean;
  attachable?: boolean;
  subnet?: string;
  gateway?: string;
  labels?: Record<string, string>;
}

export interface JoinOptions {
  aliases?: string[];
  ipv4Address?: string;
  ipv6Address?: string;
}

export interface NetworkInfo {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  attachable: boolean;
  containers?: string[];
}

/** Creates and wires drun-managed Docker networks. */
export class NetworkManager {
  constructor(private readonly client: NetworkClient | null | undefined) {}

  private requireClient(): NetworkClient {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    return this.client;
  }

  generateName(project: string): string {
    return `drun-${project}`;
  }

  generateLabels(project: string): Record<string, string> {
    return { 'drun.managed': 'true', 'drun.project': project };
  }

  async create(name: string, optsInput?: NetworkOptions | null, signal?: AbortSignal): Promise<string> {
    const opts: NetworkOptions = optsInput ?? { driver: 'bridge' };

    const createOpts: NetworkCreateOptions = {
      Driver: opts.driver ?? '',
      Internal: opts.internal ?? false,
      Attachable: opts.attachable ?? false,
      Labels: opts.labels,
    };
    if (opts.subnet) {
      const ipamConfig: { Subnet?: string; Gateway?: string } = { Subnet: opts.subnet };
      if (opts.gateway) {
        ipamConfig.Gateway = opts.gateway;
      }
      createOpts.IPAM = { Config: [ipamConfig] };
    }

    try {
      const resp = await this.requireClient().networkCreate(name, createOpts, signal);
      return resp.id;
    } catch (err) {
      throw wrapError('failed to create network', err);
    }
  }

  remove(networkId: string, signal?: AbortSignal): Promise<void> {
    return this.requireClient().networkRemove(networkId, signal);
  }

  async inspect(networkId: string, signal?: AbortSignal): Promise<NetworkInfo> {
    const resp = await this.requireClient().networkInspect(networkId, signal);
    return {
      id: resp.Id,
      name: resp.Name,
      driver: resp.Driver,
      scope: resp.Scope,
      internal: resp.Internal ?? false,
      attachable: resp.Attachable ?? false,
      containers: Object.keys(resp.Containers ?? {}),
    };
  }

  async exists(name: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.requireClient().networkInspect(name, signal);
      return true;
    } catch (err) {
      if (isErrNotFound(err)) {
        return false;
      }
      throw err;
    }
  }

  /** The ID of the network, creating it when it does not exist. */
  async ensureNetwork(name: string, opts?: NetworkOptions | null, signal?: AbortSignal): Promise<string> {
    if (await this.exists(name, signal)) {
      return (await this.inspect(name, signal)).id;
    }
    return this.create(name, opts, signal);
  }

  connect(networkId: string, containerId: string, optsInput?: JoinOptions | null, signal?: AbortSignal): Promise<void> {
    const opts = optsInput ?? {};
    const endpoint: EndpointSettings = { Aliases: opts.aliases };
    if (opts.ipv4Address || opts.ipv6Address) {
      endpoint.IPAMConfig = { IPv4Address: opts.ipv4Address ?? '', IPv6Address: opts.ipv6Address ?? '' };
    }
    return this.requireClient().networkConnect(networkId, containerId, endpoint, signal);
  }

  disconnect(networkId: string, containerId: string, force: boolean, signal?: AbortSignal): Promise<void> {
    return this.requireClient().networkDisconnect(networkId, containerId, force, signal);
  }

  /** Networks labelled `drun.managed=true`. */
  async listDrunNetworks(signal?: AbortSignal): Promise<NetworkInfo[]> {
    const networks = await this.requireClient().networkList({}, signal);
    return networks
      .filter((n) => n.Labels?.['drun.managed'] === 'true')
      .map((n) => ({
        id: n.Id,
        name: n.Name,
        driver: n.Driver,
        scope: n.Scope,
        internal: n.Internal ?? false,
        attachable: n.Attachable ?? false,
      }));
  }
}
