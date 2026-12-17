import { wrapError } from '@/common/errors';
import { atoi } from '@/common/format';
import { goQuote } from '@/common/go-quote';
import type { Config } from '@/config/config';
import type { ContainerConfig, DockerClient, HostConfig } from '@/runtime/docker-client';

/** The Docker operations the container lifecycle needs. */
export type LifecycleClient = Pick<
  DockerClient,
  'containerCreate' | 'containerStart' | 'containerStop' | 'containerRemove' | 'containerInspect'
>;

/** Per-container creation options. */
export interface ContainerOptions {
  remove?: boolean;
  detach?: boolean;
  tty?: boolean;
  interactive?: boolean;
  user?: string;
  hostname?: string;
}

/** Summary of an inspected container. */
export interface ContainerInfo {
  id: string;
  name: string;
  image: string;
  status: string;
  running: boolean;
}

/** A `ports:` entry parsed into numbers. */
export interface ParsedPortBinding {
  hostIp: string;
  hostPort: number;
  containerPort: number;
  protocol: string;
}

function parsePort(value: string, label: string): number {
  try {
    return atoi(value);
  } catch {
    throw new Error(`${label}: ${value}`);
  }
}

/** Parses `port`, `host:container` or `ip:host:container`, with an optional `/proto` suffix. */
export function parsePortBinding(input: string): ParsedPortBinding {
  const result: ParsedPortBinding = { hostIp: '', hostPort: 0, containerPort: 0, protocol: 'tcp' };
  let s = input;

  const slash = s.lastIndexOf('/');
  if (slash !== -1) {
    result.protocol = s.slice(slash + 1);
    s = s.slice(0, slash);
  }

  const parts = s.split(':');
  switch (parts.length) {
    case 1: {
      const port = parsePort(parts[0] as string, 'invalid port');
      result.containerPort = port;
      result.hostPort = port;
      break;
    }
    case 2:
      result.hostPort = parsePort(parts[0] as string, 'invalid host port');
      result.containerPort = parsePort(parts[1] as string, 'invalid container port');
      break;
    case 3:
      result.hostIp = parts[0] as string;
      result.hostPort = parsePort(parts[1] as string, 'invalid host port');
      result.containerPort = parsePort(parts[2] as string, 'invalid container port');
      break;
    default:
      throw new Error(`invalid port format: ${s}`);
  }
  return result;
}

/** Parses `512m`, `2g`, `1024k` or plain bytes. */
export function parseMemory(input: string): number {
  let s = input.trim();
  if (s === '') {
    return 0;
  }

  let multiplier = 1;
  switch (s.slice(-1).toLowerCase()) {
    case 'g':
      multiplier = 1024 * 1024 * 1024;
      s = s.slice(0, -1);
      break;
    case 'm':
      multiplier = 1024 * 1024;
      s = s.slice(0, -1);
      break;
    case 'k':
      multiplier = 1024;
      s = s.slice(0, -1);
      break;
  }

  if (!/^[+-]?\d+$/.test(s)) {
    throw new Error(`invalid memory value: ${s}`);
  }
  return Number(s) * multiplier;
}

/** Parses a CPU count (`1.5`) into nano CPUs. */
export function parseCpus(input: string): number {
  const s = input.trim();
  if (s === '') {
    return 0;
  }
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) {
    throw new Error(`invalid cpu value: ${s}`);
  }
  return Math.trunc(Number(s) * 1e9);
}

/** Creates, starts, stops, removes and inspects containers from a drun config. */
export class Lifecycle {
  constructor(private readonly client: LifecycleClient | null | undefined) {}

  private requireClient(): LifecycleClient {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    return this.client;
  }

  /** The container and host configuration for a config (mounts, ports, resources, init, network). */
  createContainerConfig(cfg: Config, _name: string): { containerConfig: ContainerConfig; hostConfig: HostConfig } {
    const containerConfig: ContainerConfig = {
      Image: cfg.image,
      WorkingDir: cfg.workdir,
      Env: cfg.env,
      Labels: { 'drun.managed': 'true' },
      Tty: false,
      OpenStdin: false,
    };

    const hostConfig: HostConfig = { AutoRemove: false };

    if (cfg.mounts.length > 0) {
      hostConfig.Binds = cfg.mounts.map((m) => `${m.source}:${m.target}${m.readOnly ? ':ro' : ''}`);
    }

    if (cfg.ports.length > 0) {
      const exposedPorts: Record<string, Record<string, never>> = {};
      const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};

      for (const p of cfg.ports) {
        let binding: ParsedPortBinding;
        try {
          binding = parsePortBinding(p);
        } catch (err) {
          throw wrapError(`invalid port binding ${goQuote(p)}`, err);
        }
        const port = `${binding.containerPort}/tcp`;
        exposedPorts[port] = {};
        portBindings[port] = [{ HostIp: binding.hostIp, HostPort: String(binding.hostPort) }];
      }

      containerConfig.ExposedPorts = exposedPorts;
      hostConfig.PortBindings = portBindings;
    }

    if (cfg.resources) {
      const { memory, cpus, pids } = cfg.resources;
      if (memory) {
        try {
          hostConfig.Memory = parseMemory(memory);
        } catch (err) {
          throw wrapError(`invalid memory value ${goQuote(memory)}`, err);
        }
      }
      if (cpus) {
        try {
          hostConfig.NanoCpus = parseCpus(cpus);
        } catch (err) {
          throw wrapError(`invalid cpu value ${goQuote(cpus)}`, err);
        }
      }
      if (pids !== undefined && pids > 0) {
        hostConfig.PidsLimit = pids;
      }
    }

    if (cfg.process?.init) {
      hostConfig.Init = true;
    }

    if (cfg.network && cfg.network.mode !== '') {
      hostConfig.NetworkMode = cfg.network.mode;
    }

    return { containerConfig, hostConfig };
  }

  async create(cfg: Config, name: string, opts?: ContainerOptions | null, signal?: AbortSignal): Promise<string> {
    const { containerConfig, hostConfig } = this.createContainerConfig(cfg, name);

    if (opts) {
      containerConfig.Tty = opts.tty ?? false;
      containerConfig.OpenStdin = opts.interactive ?? false;
      hostConfig.AutoRemove = opts.remove ?? false;
      if (opts.user) {
        containerConfig.User = opts.user;
      }
      if (opts.hostname) {
        containerConfig.Hostname = opts.hostname;
      }
    }

    try {
      const resp = await this.requireClient().containerCreate(containerConfig, hostConfig, {}, name, signal);
      return resp.id;
    } catch (err) {
      throw wrapError('failed to create container', err);
    }
  }

  start(containerId: string, signal?: AbortSignal): Promise<void> {
    return this.requireClient().containerStart(containerId, signal);
  }

  /** `timeout` in seconds; `undefined` uses the daemon default. */
  stop(containerId: string, timeout?: number, signal?: AbortSignal): Promise<void> {
    return this.requireClient().containerStop(containerId, timeout, signal);
  }

  remove(containerId: string, force: boolean, signal?: AbortSignal): Promise<void> {
    return this.requireClient().containerRemove(containerId, { force, removeVolumes: false }, signal);
  }

  async inspect(containerId: string, signal?: AbortSignal): Promise<ContainerInfo> {
    const resp = await this.requireClient().containerInspect(containerId, signal);
    return {
      id: resp.Id,
      name: resp.Name,
      image: resp.Config?.Image ?? '',
      status: resp.State?.Status ?? '',
      running: resp.State?.Running ?? false,
    };
  }
}
