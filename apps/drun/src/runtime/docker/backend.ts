import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { wrapError } from '@/common/errors';
import { atoi } from '@/common/format';
import { BufferWriter, MultiWriter, discard, type Writer } from '@/common/writer';
import {
  BackendType,
  InstanceStatus,
  type ExecOptions,
  type ExecResult,
  type InstanceInfo,
  type InstanceSpec,
  type RuntimeBackend,
} from '@/runtime/backend';
import {
  DockerClient,
  copyStream,
  demuxStream,
  type ContainerConfig,
  type Filters,
  type HostConfig,
} from '@/runtime/docker-client';
import { DEFAULT_PUBLISH_HOST_IP } from '@/config/network';

/**
 * The subset of the Docker client the backend uses. `DockerClient` satisfies it; tests can pass a
 * fake.
 */
export type DockerApi = Pick<
  DockerClient,
  | 'ping'
  | 'close'
  | 'containerCreate'
  | 'containerStart'
  | 'containerStop'
  | 'containerRemove'
  | 'containerInspect'
  | 'containerList'
  | 'execCreate'
  | 'execAttach'
  | 'execInspect'
  | 'imagePull'
  | 'imageList'
>;

/** The Windows Docker Desktop named pipe, tried after the Unix sockets on win32. */
export const WINDOWS_DOCKER_PIPE_HOST = 'npipe:////./pipe/docker_engine';

/** `RuntimeBackend` on Docker containers. */
export class DockerBackend implements RuntimeBackend {
  /**
   * `new DockerBackend()` is Go's zero `&DockerBackend{}` (no client, never available);
   * `new DockerBackend(client)` is `NewDockerBackendFromClient`.
   */
  constructor(
    private readonly client: DockerApi | null = null,
    readonly host = '',
  ) {}

  name(): string {
    return 'docker';
  }

  type(): BackendType {
    return BackendType.Docker;
  }

  async available(): Promise<boolean> {
    if (!this.client) {
      return false;
    }
    try {
      await this.client.ping();
      return true;
    } catch {
      return false;
    }
  }

  private api(): DockerApi {
    if (!this.client) {
      // Go dereferences a nil client here and panics.
      throw new Error('docker client is not initialized');
    }
    return this.client;
  }

  async create(spec: InstanceSpec, signal?: AbortSignal): Promise<string> {
    const containerCfg: ContainerConfig = {
      Image: spec.image ?? '',
      WorkingDir: spec.workdir ?? '',
      Cmd: spec.command,
      Labels: spec.labels ? { ...spec.labels } : {},
      Tty: false,
      OpenStdin: false,
    };

    const env = Object.entries(spec.env ?? {});
    if (env.length > 0) {
      containerCfg.Env = env.map(([key, value]) => `${key}=${value}`);
    }

    (containerCfg.Labels as Record<string, string>)['drun.managed'] = 'true';

    const hostCfg: HostConfig = { AutoRemove: false };

    if (spec.mounts && spec.mounts.length > 0) {
      hostCfg.Binds = spec.mounts.map((m) => `${m.source}:${m.target}${m.readOnly ? ':ro' : ''}`);
    }

    if (spec.ports && spec.ports.length > 0) {
      const exposedPorts: Record<string, Record<string, never>> = {};
      const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
      for (const p of spec.ports) {
        const protocol = p.protocol || 'tcp';
        const port = `${p.containerPort}/${protocol}`;
        exposedPorts[port] = {};
        // No address means loopback: Go sent an empty HostIp, which publishes on every interface.
        (portBindings[port] ??= []).push({ HostIp: p.hostIp || DEFAULT_PUBLISH_HOST_IP, HostPort: p.hostPort ?? '' });
      }
      containerCfg.ExposedPorts = exposedPorts;
      hostCfg.PortBindings = portBindings;
    }

    const resources = spec.resources ?? {};
    if ((resources.memoryMb ?? 0) > 0) {
      hostCfg.Memory = (resources.memoryMb as number) * 1024 * 1024;
    }
    if ((resources.cpuCores ?? 0) > 0) {
      hostCfg.NanoCpus = Math.trunc((resources.cpuCores as number) * 1e9);
    }
    if ((resources.maxPids ?? 0) > 0) {
      hostCfg.PidsLimit = resources.maxPids as number;
    }

    if (spec.network?.mode) {
      hostCfg.NetworkMode = spec.network.mode;
    }

    try {
      const resp = await this.api().containerCreate(containerCfg, hostCfg, {}, spec.name ?? '', signal);
      return resp.id;
    } catch (err) {
      throw wrapError('failed to create container', err);
    }
  }

  async start(id: string, signal?: AbortSignal): Promise<void> {
    await this.api().containerStart(id, signal);
  }

  /** `timeout` in seconds, like Go's `Stop(ctx, id, timeout int)`; 0 uses the daemon default. */
  async stop(id: string, timeout: number, signal?: AbortSignal): Promise<void> {
    await this.api().containerStop(id, timeout > 0 ? timeout : undefined, signal);
  }

  async remove(id: string, signal?: AbortSignal): Promise<void> {
    await this.api().containerRemove(id, { force: true, removeVolumes: false }, signal);
  }

  async inspect(id: string, signal?: AbortSignal): Promise<InstanceInfo> {
    const resp = await this.api().containerInspect(id, signal);

    const ports: Record<string, string> = {};
    const portMap = (resp.NetworkSettings?.Ports ?? {}) as Record<string, Array<{ HostPort?: string }> | null>;
    for (const [containerPort, bindings] of Object.entries(portMap)) {
      if (bindings && bindings.length > 0) {
        ports[containerPort] = bindings[0]?.HostPort ?? '';
      }
    }

    // Docker Engine 29 dropped the deprecated top-level IPAddress; fall back to the first network's.
    const settings = resp.NetworkSettings as
      { IPAddress?: string; Networks?: Record<string, { IPAddress?: string }> } | undefined;
    const ipAddress =
      settings?.IPAddress ||
      Object.values(settings?.Networks ?? {})
        .map((network) => network.IPAddress ?? '')
        .find((ip) => ip !== '') ||
      '';

    return {
      id: resp.Id,
      name: (resp.Name ?? '').replace(/^\//, ''),
      status: mapState(resp.State?.Status ?? ''),
      ipAddress,
      ports,
      startedAt: resp.State?.StartedAt ?? '',
      labels: resp.Config?.Labels ?? {},
    };
  }

  async exec(id: string, cmd: string[], opts: ExecOptions = {}, signal?: AbortSignal): Promise<ExecResult> {
    let execId: string;
    try {
      execId = (
        await this.api().execCreate(
          id,
          {
            Cmd: cmd,
            Tty: opts.tty ?? false,
            Privileged: opts.privileged ?? false,
            User: opts.user ?? '',
            WorkingDir: opts.workingDir ?? '',
            Env: opts.env,
            AttachStdin: opts.stdin != null,
            AttachStdout: true,
            AttachStderr: true,
          },
          signal,
        )
      ).id;
    } catch (err) {
      throw wrapError('failed to create exec', err);
    }

    let conn: Awaited<ReturnType<DockerApi['execAttach']>>;
    try {
      conn = await this.api().execAttach(execId, { tty: opts.tty ?? false, stdin: opts.stdin != null }, signal);
    } catch (err) {
      throw wrapError('failed to attach to exec', err);
    }

    const stdout = new BufferWriter();
    const stderr = new BufferWriter();
    const outWriter: Writer = opts.stdout ? new MultiWriter(stdout, opts.stdout) : stdout;
    const errWriter: Writer = opts.stderr ? new MultiWriter(stderr, opts.stderr) : stderr;

    if (opts.stdin) {
      // Go attached stdin without writing to it; forwarding it lets commands read their input.
      opts.stdin.pipe(conn);
    }

    try {
      if (opts.tty) {
        await copyStream(conn, outWriter);
      } else {
        await demuxStream(conn, outWriter, errWriter);
      }
    } catch (err) {
      throw wrapError('failed to read exec output', err);
    } finally {
      conn.destroy();
    }

    let exitCode: number;
    try {
      exitCode = (await this.api().execInspect(execId, signal)).ExitCode;
    } catch (err) {
      throw wrapError('failed to inspect exec', err);
    }

    return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
  }

  async execInteractive(id: string, cmd: string[], opts: ExecOptions = {}, signal?: AbortSignal): Promise<void> {
    let execId: string;
    try {
      execId = (
        await this.api().execCreate(
          id,
          {
            Cmd: cmd,
            Tty: opts.tty ?? false,
            Privileged: opts.privileged ?? false,
            User: opts.user ?? '',
            WorkingDir: opts.workingDir ?? '',
            Env: opts.env,
            AttachStdin: true,
            AttachStdout: true,
            AttachStderr: true,
          },
          signal,
        )
      ).id;
    } catch (err) {
      throw wrapError('failed to create exec', err);
    }

    let conn: Awaited<ReturnType<DockerApi['execAttach']>>;
    try {
      conn = await this.api().execAttach(execId, { tty: opts.tty ?? false, stdin: true }, signal);
    } catch (err) {
      throw wrapError('failed to attach to exec', err);
    }

    try {
      if (opts.stdin) {
        // Copy stdin, then half-close the connection (Go's CloseWrite).
        opts.stdin.pipe(conn, { end: true });
      }

      if (opts.stdout) {
        try {
          if (opts.tty) {
            // TTY mode: raw stream, no multiplexing.
            await copyStream(conn, opts.stdout);
          } else {
            // Non-TTY: Docker multiplexes stdout/stderr with 8-byte headers.
            await demuxStream(conn, opts.stdout, opts.stderr ?? discard);
          }
        } catch (err) {
          throw wrapError('failed to read exec output', err);
        }
      }
    } finally {
      if (opts.stdin) {
        opts.stdin.unpipe(conn);
      }
      conn.destroy();
    }
  }

  async pullImage(name: string, signal?: AbortSignal): Promise<void> {
    let reader: NodeJS.ReadableStream;
    try {
      reader = await this.api().imagePull(name, signal);
    } catch (err) {
      throw wrapError('failed to pull image', err);
    }
    // Consume the progress stream to complete the pull (errors ignored, like io.Copy to Discard).
    await new Promise<void>((resolve) => {
      reader.on('data', () => undefined);
      reader.on('end', () => resolve());
      reader.on('close', () => resolve());
      reader.on('error', () => resolve());
    });
  }

  async hasImage(name: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const images = await this.api().imageList({ filters: { reference: [name] } }, signal);
      return images.length > 0;
    } catch (err) {
      throw wrapError('failed to list images', err);
    }
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.close();
    }
  }

  /** Containers matching the filters (`name`, `label`, ... → one value each). */
  async listContainers(filterArgs?: Record<string, string> | null, signal?: AbortSignal): Promise<InstanceInfo[]> {
    const filters: Filters = {};
    for (const [key, value] of Object.entries(filterArgs ?? {})) {
      (filters[key] ??= []).push(value);
    }

    const containers = await this.api().containerList(
      { all: true, filters: Object.keys(filters).length > 0 ? filters : undefined },
      signal,
    );

    return containers.map((c) => ({
      id: c.Id,
      name: c.Names && c.Names.length > 0 ? (c.Names[0] as string).replace(/^\//, '') : '',
      status: mapState(c.State ?? ''),
      labels: c.Labels ?? {},
    }));
  }

  /** The underlying Docker client (`null` for a zero backend). */
  getClient(): DockerApi | null {
    return this.client;
  }
}

function mapState(state: string): InstanceStatus {
  switch (state) {
    case 'created':
      return InstanceStatus.Created;
    case 'running':
      return InstanceStatus.Running;
    case 'paused':
      return InstanceStatus.Paused;
    case 'exited':
    case 'stopped':
      return InstanceStatus.Stopped;
    case 'dead':
      return InstanceStatus.Dead;
    default:
      return InstanceStatus.Unknown;
  }
}

/**
 * Creates a Docker backend. With an explicit host it connects there; otherwise it tries
 * `DOCKER_HOST` / the platform default, then the common socket paths (OrbStack, Colima, Docker
 * Desktop, ...), then on Windows the Docker Desktop named pipe. When nothing answers it returns
 * the environment-based backend anyway, for better error messages later.
 */
export async function newDockerBackend(host = '', _signal?: AbortSignal): Promise<DockerBackend> {
  if (host !== '') {
    return newDockerBackendWithHost(host);
  }

  let backend: DockerBackend | undefined;
  try {
    backend = newDockerBackendFromEnv();
  } catch {
    backend = undefined;
  }
  if (backend && (await backend.available())) {
    return backend;
  }

  const candidates = getDockerSocketPaths().map((path) => `unix://${path}`);
  if (process.platform === 'win32') {
    candidates.push(WINDOWS_DOCKER_PIPE_HOST);
  }
  for (const candidate of candidates) {
    try {
      const socketBackend = newDockerBackendWithHost(candidate);
      if (await socketBackend.available()) {
        return socketBackend;
      }
    } catch {
      // Try the next location.
    }
  }

  if (backend) {
    return backend;
  }
  return newDockerBackendFromEnv();
}

function newDockerBackendFromEnv(): DockerBackend {
  try {
    return new DockerBackend(DockerClient.create());
  } catch (err) {
    throw wrapError('failed to create docker client', err);
  }
}

function newDockerBackendWithHost(host: string): DockerBackend {
  try {
    return new DockerBackend(DockerClient.create(host), host);
  } catch (err) {
    throw wrapError('failed to create docker client', err);
  }
}

/** Common Docker socket paths that exist on this machine, in the order they are tried. */
export function getDockerSocketPaths(): string[] {
  const home = homedir();
  const paths = [
    '/var/run/docker.sock', // Default Linux/Docker Desktop
    join(home, '.orbstack/run/docker.sock'), // OrbStack (macOS)
    join(home, '.colima/default/docker.sock'), // Colima (macOS/Linux)
    join(home, '.colima/docker.sock'), // Colima alternative
    join(home, '.docker/run/docker.sock'), // Docker Desktop (macOS)
    '/run/docker.sock', // Alternative Linux path
  ];
  return paths.filter((path) => {
    try {
      statSync(path);
      return true;
    } catch {
      return false;
    }
  });
}

/** `NewDockerBackendFromClient`. */
export function newDockerBackendFromClient(client: DockerApi | null): DockerBackend {
  return new DockerBackend(client);
}

/**
 * Go's raw `stdCopy`: copies everything from `src` to `stdout` without demultiplexing (the
 * backend itself now demultiplexes with `demuxStream`). Resolves with the bytes written.
 */
export function stdCopy(stdout: Writer, _stderr: Writer, src: NodeJS.ReadableStream): Promise<number> {
  return copyStream(src, stdout);
}

/** Splits `8080`, `8080:80`, `127.0.0.1:8080:80` and an optional `/proto` suffix. */
export function parsePortString(input: string): {
  hostIp: string;
  hostPort: string;
  containerPort: string;
  protocol: string;
} {
  let s = input;
  let protocol = 'tcp';
  const slash = s.lastIndexOf('/');
  if (slash !== -1) {
    protocol = s.slice(slash + 1);
    s = s.slice(0, slash);
  }

  let hostIp = '';
  let hostPort = '';
  let containerPort = '';
  const parts = s.split(':');
  switch (parts.length) {
    case 1:
      containerPort = parts[0] as string;
      hostPort = parts[0] as string;
      break;
    case 2:
      hostPort = parts[0] as string;
      containerPort = parts[1] as string;
      break;
    case 3:
      hostIp = parts[0] as string;
      hostPort = parts[1] as string;
      containerPort = parts[2] as string;
      break;
  }
  return { hostIp, hostPort, containerPort, protocol };
}

/** Converts `1g`, `512m`, `64k` or a plain byte count to bytes. */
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

  let value: number;
  try {
    value = atoi(s);
  } catch {
    throw new Error(`invalid memory value: ${s}`);
  }
  return value * multiplier;
}
