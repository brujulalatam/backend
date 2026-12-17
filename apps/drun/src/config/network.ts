import { wrapError } from '@/common/errors';
import { atoi } from '@/common/format';
import { goQuote } from '@/common/go-quote';
import { ConfigError } from '@/config/errors';

export const NetworkMode = {
  Bridge: 'bridge',
  Host: 'host',
  None: 'none',
} as const;
export type NetworkMode = (typeof NetworkMode)[keyof typeof NetworkMode];

const VALID_MODES = new Set(['bridge', 'host', 'none', '']);

/** `network:` section of `.drun.yaml`. */
export class NetworkConfig {
  mode = '';
  join: string[] = [];
  aliases: string[] = [];

  constructor(init: Partial<Pick<NetworkConfig, 'mode' | 'join' | 'aliases'>> = {}) {
    Object.assign(this, init);
  }

  validate(): void {
    if (!VALID_MODES.has(this.mode)) {
      throw new ConfigError('network.mode', `invalid mode "${this.mode}", must be one of: bridge, host, none`);
    }
    if (this.mode === 'host' && this.join.length > 0) {
      throw new ConfigError('network.join', 'cannot join networks when using host network mode');
    }
  }

  getMode(): NetworkMode {
    if (this.mode === '') {
      return NetworkMode.Bridge;
    }
    return this.mode as NetworkMode;
  }
}

/**
 * Host address that published ports bind to when a spec names no IP. Go (and plain Docker) used
 * every interface (`0.0.0.0`), which exposed dev servers and the LSP/DAP debugger ports to the
 * whole network; drun publishes on loopback unless the spec asks for an address
 * (`0.0.0.0:8080:80`).
 */
export const DEFAULT_PUBLISH_HOST_IP = '127.0.0.1';

/** A parsed `ports:` entry (`[ip:]host:container[/proto]`). */
export class PortBinding {
  hostIp = DEFAULT_PUBLISH_HOST_IP;
  hostPort = '';
  containerPort = '';
  protocol = 'tcp';

  constructor(init: Partial<Pick<PortBinding, 'hostIp' | 'hostPort' | 'containerPort' | 'protocol'>> = {}) {
    Object.assign(this, init);
  }

  toString(): string {
    let base = `${this.hostIp}:${this.hostPort}:${this.containerPort}`;
    if (this.protocol !== 'tcp') {
      base += `/${this.protocol}`;
    }
    return base;
  }
}

/**
 * Parses `8080`, `8080:80`, `127.0.0.1:8080:80`, `8080:80/udp` and port ranges. Specs without an
 * address get {@link DEFAULT_PUBLISH_HOST_IP}.
 */
export function parsePortBinding(input: string): PortBinding {
  const pb = new PortBinding();
  let s = input;

  const slash = s.lastIndexOf('/');
  if (slash !== -1) {
    const proto = s.slice(slash + 1);
    if (proto !== 'tcp' && proto !== 'udp') {
      throw new Error(`invalid protocol "${proto}"`);
    }
    pb.protocol = proto;
    s = s.slice(0, slash);
  }

  const parts = s.split(':');
  switch (parts.length) {
    case 1:
      validatePort(parts[0] as string);
      pb.hostPort = parts[0] as string;
      pb.containerPort = parts[0] as string;
      break;
    case 2:
      validatePort(parts[0] as string);
      validatePort(parts[1] as string);
      pb.hostPort = parts[0] as string;
      pb.containerPort = parts[1] as string;
      break;
    case 3:
      // An empty address (`:8080:80`) means "not given": keep the loopback default.
      pb.hostIp = (parts[0] as string) || DEFAULT_PUBLISH_HOST_IP;
      validatePort(parts[1] as string);
      validatePort(parts[2] as string);
      pb.hostPort = parts[1] as string;
      pb.containerPort = parts[2] as string;
      break;
    default:
      throw new Error(`invalid port format: ${s}`);
  }
  return pb;
}

function validatePort(s: string): void {
  if (s.includes('-')) {
    const parts = s.split('-');
    if (parts.length !== 2) {
      throw new Error(`invalid port range: ${s}`);
    }
    for (const part of parts) {
      validatePort(part);
    }
    return;
  }

  let port: number;
  try {
    port = atoi(s);
  } catch {
    throw new Error(`invalid port number: ${s}`);
  }
  if (port < 1 || port > 65535) {
    throw new Error(`port out of range: ${port}`);
  }
}

/** Docker `ExposedPorts` and `HostConfig.PortBindings` for a list of port specs. */
export interface DockerPortBindings {
  exposedPorts: Record<string, Record<string, never>>;
  portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>>;
}

function portRange(value: string): [number, number] {
  const [first, last = first] = value.split('-') as [string, string?];
  return [atoi(first), atoi(last)];
}

/**
 * Builds the Docker port configuration for `ports:` specs (`container`, `host:container`,
 * `ip:host:container`, each with an optional `/tcp` or `/udp`). Every binding gets an explicit
 * `HostIp`: the address from the spec, or {@link DEFAULT_PUBLISH_HOST_IP}. Ranges are expanded
 * one port at a time; a single container port with a host range lets Docker pick a free host
 * port from it. An invalid spec throws `invalid port binding "<spec>": <reason>`.
 */
export function dockerPortBindings(specs: readonly string[]): DockerPortBindings {
  const result: DockerPortBindings = { exposedPorts: {}, portBindings: {} };
  for (const spec of specs) {
    let pb: PortBinding;
    try {
      pb = parsePortBinding(spec);
    } catch (err) {
      throw wrapError(`invalid port binding ${goQuote(spec)}`, err);
    }
    const [containerFirst, containerLast] = portRange(pb.containerPort);
    const [hostFirst, hostLast] = portRange(pb.hostPort);
    const containerCount = containerLast - containerFirst + 1;
    const hostCount = hostLast - hostFirst + 1;
    if (containerCount < 1 || hostCount < 1) {
      throw new Error(`invalid port binding ${goQuote(spec)}: empty port range`);
    }
    if (containerCount > 1 && containerCount !== hostCount) {
      throw new Error(`invalid port binding ${goQuote(spec)}: host and container port ranges differ in size`);
    }
    for (let i = 0; i < containerCount; i++) {
      const key = `${containerFirst + i}/${pb.protocol}`;
      const hostPort = containerCount > 1 ? String(hostFirst + i) : pb.hostPort;
      result.exposedPorts[key] = {};
      (result.portBindings[key] ??= []).push({ HostIp: pb.hostIp, HostPort: hostPort });
    }
  }
  return result;
}

/** True when one of `specs` already publishes `containerPort` (any protocol). */
export function publishesContainerPort(specs: readonly string[], containerPort: number): boolean {
  return specs.some((spec) => {
    try {
      const [first, last] = portRange(parsePortBinding(spec).containerPort);
      return containerPort >= first && containerPort <= last;
    } catch {
      return false;
    }
  });
}
