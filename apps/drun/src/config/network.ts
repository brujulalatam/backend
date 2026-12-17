import { atoi } from '@/common/format';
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

/** A parsed `ports:` entry (`[ip:]host:container[/proto]`). */
export class PortBinding {
  hostIp = '0.0.0.0';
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

/** Parses `8080`, `8080:80`, `127.0.0.1:8080:80`, `8080:80/udp` and port ranges. */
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
      pb.hostIp = parts[0] as string;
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
