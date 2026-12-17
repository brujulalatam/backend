import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Duplex, Readable } from 'node:stream';
import Docker from 'dockerode';
import { ContextCanceledError, DeadlineExceededError, signalError } from '@/common/errors';
import type { Writer } from '@/common/writer';

/**
 * A thin Docker Engine API client shaped like the Go SDK (`client.Client`) that drun's Go code
 * used: same operations and arguments, errors normalized to the Go SDK's messages
 * (`Error response from daemon: ...`, `Cannot connect to the Docker daemon at ...`), and an
 * optional `AbortSignal` in place of Go's `context.Context`.
 */

/** Go `filters.Args`: filter name → values. */
export type Filters = Record<string, string[]>;

export type ContainerSummary = Docker.ContainerInfo;
export type ContainerInspect = Docker.ContainerInspectInfo;
export type ImageSummary = Docker.ImageInfo;
export type ImageInspect = Docker.ImageInspectInfo;
export type NetworkSummary = Docker.NetworkInspectInfo;
export type HostConfig = Docker.HostConfig;

/** Go `container.Config` (the body fields of `POST /containers/create` without `HostConfig`). */
export interface ContainerConfig {
  Image?: string;
  WorkingDir?: string;
  Env?: string[];
  Cmd?: string[];
  Entrypoint?: string[];
  Labels?: Record<string, string>;
  Tty?: boolean;
  OpenStdin?: boolean;
  User?: string;
  Hostname?: string;
  ExposedPorts?: Record<string, Record<string, never>>;
}

/** Go `network.NetworkingConfig`. */
export interface NetworkingConfig {
  EndpointsConfig?: Record<string, EndpointSettings>;
}

/** Go `network.EndpointSettings`. */
export interface EndpointSettings {
  Aliases?: string[];
  IPAMConfig?: { IPv4Address?: string; IPv6Address?: string };
}

/** One entry of `GET /containers/{id}/changes` (Kind: 0 modified, 1 added, 2 deleted). */
export interface FilesystemChange {
  Path: string;
  Kind: number;
}

/** `GET /containers/{id}/top`. */
export interface ContainerTop {
  Titles: string[];
  Processes: string[][];
}

/** Go `container.ExecOptions`. */
export interface ExecConfig {
  Cmd: string[];
  Tty?: boolean;
  Privileged?: boolean;
  User?: string;
  WorkingDir?: string;
  Env?: string[];
  AttachStdin?: boolean;
  AttachStdout?: boolean;
  AttachStderr?: boolean;
}

/** `GET /exec/{id}/json`. */
export interface ExecInspect {
  ExitCode: number;
  Running: boolean;
}

/** Go `network.CreateOptions`. */
export interface NetworkCreateOptions {
  Driver?: string;
  Internal?: boolean;
  Attachable?: boolean;
  Labels?: Record<string, string>;
  IPAM?: { Config: Array<{ Subnet?: string; Gateway?: string }> };
}

/** Go `container.CommitOptions`. */
export interface CommitOptions {
  reference?: string;
  comment?: string;
  author?: string;
  pause?: boolean;
}

/** Go `types.ImageBuildOptions` (the subset drun uses). */
export interface ImageBuildOptions {
  dockerfile?: string;
  tags?: string[];
  noCache?: boolean;
  remove?: boolean;
  forceRemove?: boolean;
  suppressOutput?: boolean;
}

/** An error returned by the Docker daemon (HTTP status >= 400). */
export class DockerApiError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'DockerApiError';
  }
}

/** Go `client.IsErrNotFound`. */
export function isErrNotFound(err: unknown): boolean {
  return err instanceof DockerApiError && err.statusCode === 404;
}

interface ModemError {
  statusCode?: number;
  json?: unknown;
  reason?: string;
  code?: string;
  name?: string;
  message?: string;
}

/** Converts a dockerode/docker-modem error into the Go SDK's error message. */
export function normalizeDockerError(err: unknown, host: string, signal?: AbortSignal): Error {
  if (signal?.aborted) {
    return signalError(signal);
  }
  if (err instanceof ContextCanceledError || err instanceof DeadlineExceededError || err instanceof DockerApiError) {
    return err;
  }
  const e = (err ?? {}) as ModemError;
  if (e.name === 'AbortError') {
    return new ContextCanceledError();
  }
  if (typeof e.statusCode === 'number') {
    let detail: string;
    if (e.json && typeof e.json === 'object' && 'message' in e.json) {
      detail = String((e.json as { message: unknown }).message);
    } else if (typeof e.json === 'string' && e.json !== '') {
      detail = e.json.trim();
    } else {
      detail = e.reason ?? e.message ?? 'unknown error';
    }
    return new DockerApiError(`Error response from daemon: ${detail}`, e.statusCode);
  }
  if (e.code === 'EACCES' || e.code === 'EPERM') {
    return new Error(
      `permission denied while trying to connect to the Docker daemon socket at ${host}: ${e.message ?? e.code}`,
      { cause: err },
    );
  }
  if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET') {
    return new Error(`Cannot connect to the Docker daemon at ${host}. Is the docker daemon running?`, { cause: err });
  }
  if (err instanceof Error) {
    return err;
  }
  return new Error(String(err));
}

/** Splits `repo[:tag]` the way the Go SDK splits a commit/pull reference. */
export function splitReference(reference: string): { repo: string; tag: string } {
  const lastColon = reference.lastIndexOf(':');
  const lastSlash = reference.lastIndexOf('/');
  if (lastColon > lastSlash) {
    return { repo: reference.slice(0, lastColon), tag: reference.slice(lastColon + 1) };
  }
  return { repo: reference, tag: '' };
}

/** Dockerode options for an explicit Docker host URL (`client.WithHost`). */
export function dockerOptionsForHost(host: string): Docker.DockerOptions {
  // Explicit undefined values override docker-modem's DOCKER_HOST-derived defaults.
  const base: Docker.DockerOptions = {
    socketPath: undefined,
    host: undefined,
    port: undefined,
    protocol: undefined,
  };
  if (host.startsWith('unix://')) {
    return { ...base, socketPath: host.slice('unix://'.length) };
  }
  if (host.startsWith('npipe://')) {
    return { ...base, socketPath: host.slice('npipe://'.length) || '//./pipe/docker_engine' };
  }
  let url: URL;
  try {
    url = new URL(host);
  } catch {
    throw new Error(`unable to parse docker host \`${host}\``);
  }
  switch (url.protocol) {
    case 'tcp:':
    case 'http:':
    case 'https:': {
      const tls = url.protocol === 'https:' || process.env.DOCKER_TLS_VERIFY === '1' || url.port === '2376';
      const options: Docker.DockerOptions = {
        ...base,
        host: url.hostname,
        port: url.port || (tls ? 2376 : 2375),
        protocol: tls ? 'https' : 'http',
      };
      const certPath = process.env.DOCKER_CERT_PATH;
      if (tls && certPath) {
        options.ca = readFileSync(join(certPath, 'ca.pem'));
        options.cert = readFileSync(join(certPath, 'cert.pem'));
        options.key = readFileSync(join(certPath, 'key.pem'));
      }
      return options;
    }
    case 'ssh:':
      return {
        ...base,
        protocol: 'ssh',
        host: url.hostname,
        port: url.port || 22,
        username: url.username || undefined,
        sshOptions: { agent: process.env.SSH_AUTH_SOCK },
      } as Docker.DockerOptions;
    default:
      throw new Error(`unable to parse docker host \`${host}\``);
  }
}

/** The Docker host URL dockerode uses when created from the environment (`client.FromEnv`). */
export function hostFromEnv(): string {
  if (process.env.DOCKER_HOST) {
    return process.env.DOCKER_HOST;
  }
  return process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
}

function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

/**
 * Docker's `stdcopy.StdCopy`: demultiplexes a non-TTY attach stream (8-byte frame headers) into
 * stdout and stderr. Resolves with the number of payload bytes written when the stream ends.
 */
export function demuxStream(stream: NodeJS.ReadableStream, stdout: Writer, stderr: Writer): Promise<number> {
  return new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0);
    let written = 0;
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (err) {
        reject(err);
      } else {
        resolve(written);
      }
    };
    stream.on('data', (chunk: Buffer | string) => {
      pending = Buffer.concat([pending, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      while (pending.length >= 8) {
        const streamType = pending[0];
        const size = pending.readUInt32BE(4);
        if (pending.length < 8 + size) {
          break;
        }
        const payload = pending.subarray(8, 8 + size);
        pending = pending.subarray(8 + size);
        switch (streamType) {
          case 0:
          case 1:
            stdout.write(payload);
            written += payload.length;
            break;
          case 2:
            stderr.write(payload);
            written += payload.length;
            break;
          case 3:
            finish(new Error(`error from daemon in stream: ${payload.toString()}`));
            return;
          default:
            finish(new Error(`Unrecognized input header: ${streamType}`));
            return;
        }
      }
    });
    stream.on('end', () => finish());
    stream.on('close', () => finish());
    stream.on('error', (err: Error) => finish(err));
  });
}

/** Copies a raw (TTY) stream to a writer until it ends. */
export function copyStream(stream: NodeJS.ReadableStream, out: Writer): Promise<number> {
  return new Promise((resolve, reject) => {
    let written = 0;
    let settled = false;
    const finish = (err?: Error): void => {
      if (!settled) {
        settled = true;
        if (err) {
          reject(err);
        } else {
          resolve(written);
        }
      }
    };
    stream.on('data', (chunk: Buffer | string) => {
      out.write(chunk);
      written += chunk.length;
    });
    stream.on('end', () => finish());
    stream.on('close', () => finish());
    stream.on('error', (err: Error) => finish(err));
  });
}

/** Destroys the stream and rejects with the context error when the signal aborts. */
export function bindStreamToSignal(stream: { destroy(error?: Error): unknown }, signal?: AbortSignal): () => void {
  if (!signal) {
    return () => undefined;
  }
  const onAbort = (): void => {
    stream.destroy(signalError(signal));
  };
  if (signal.aborted) {
    onAbort();
    return () => undefined;
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

/** Drops undefined values so docker-modem does not send them as empty query parameters. */
function clean<T extends Record<string, unknown>>(options: T): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result as T;
}

/** Dockerode methods whose published typings omit the options argument they accept at runtime. */
interface LooseDocker {
  ping(options: object): Promise<unknown>;
  getImages(options: object): Promise<unknown>;
}
interface LooseNetwork {
  inspect(options: object): Promise<unknown>;
}

export class DockerClient {
  readonly api: Docker;
  readonly host: string;

  constructor(api: Docker, host: string) {
    this.api = api;
    this.host = host;
  }

  /** `client.NewClientWithOpts(client.WithHost(host))`, or `client.FromEnv` without a host. */
  static create(host?: string): DockerClient {
    if (host) {
      return new DockerClient(new Docker(dockerOptionsForHost(host)), host);
    }
    return new DockerClient(new Docker(), hostFromEnv());
  }

  private async call<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      throw signalError(signal);
    }
    try {
      return await fn();
    } catch (err) {
      throw normalizeDockerError(err, this.host, signal);
    }
  }

  ping(signal?: AbortSignal): Promise<string> {
    return this.call(signal, async () => {
      const result = await (this.api as unknown as LooseDocker).ping(clean({ abortSignal: signal }));
      return Buffer.isBuffer(result) ? result.toString() : String(result);
    });
  }

  /** Nothing to release: dockerode keeps no persistent connection. */
  close(): Promise<void> {
    return Promise.resolve();
  }

  // Containers

  containerList(options: { all?: boolean; filters?: Filters } = {}, signal?: AbortSignal): Promise<ContainerSummary[]> {
    return this.call(signal, () =>
      this.api.listContainers(
        clean({
          all: options.all ?? false,
          filters: options.filters ? JSON.stringify(options.filters) : undefined,
          abortSignal: signal,
        }) as Docker.ContainerListOptions & Record<string, unknown>,
      ),
    );
  }

  containerCreate(
    config: ContainerConfig,
    hostConfig: HostConfig | undefined,
    networkingConfig: NetworkingConfig | undefined,
    name: string,
    signal?: AbortSignal,
  ): Promise<{ id: string }> {
    return this.call(signal, async () => {
      const body: Docker.ContainerCreateOptions = { ...config, abortSignal: signal } as Docker.ContainerCreateOptions;
      if (name !== '') {
        body.name = name;
      }
      if (hostConfig) {
        body.HostConfig = hostConfig;
      }
      if (networkingConfig) {
        body.NetworkingConfig = networkingConfig as Docker.ContainerCreateOptions['NetworkingConfig'];
      }
      const container = await this.api.createContainer(body);
      return { id: container.id };
    });
  }

  containerStart(id: string, signal?: AbortSignal): Promise<void> {
    return this.call(signal, async () => {
      await this.api.getContainer(id).start(clean({ abortSignal: signal }));
    });
  }

  /** `timeout` in seconds; `undefined` uses the daemon default. */
  containerStop(id: string, timeout?: number, signal?: AbortSignal): Promise<void> {
    return this.call(signal, async () => {
      try {
        await this.api.getContainer(id).stop(clean({ t: timeout, abortSignal: signal }) as Docker.ContainerStopOptions);
      } catch (err) {
        // 304: already stopped, which the Go SDK treats as success.
        if ((err as ModemError).statusCode !== 304) {
          throw err;
        }
      }
    });
  }

  containerRestart(id: string, timeout?: number, signal?: AbortSignal): Promise<void> {
    return this.call(signal, async () => {
      await this.api.getContainer(id).restart(clean({ t: timeout, abortSignal: signal }));
    });
  }

  containerRemove(
    id: string,
    options: { force?: boolean; removeVolumes?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<void> {
    return this.call(signal, async () => {
      await this.api.getContainer(id).remove(
        clean({
          force: options.force ?? false,
          v: options.removeVolumes ?? false,
          abortSignal: signal,
        }) as Docker.ContainerRemoveOptions,
      );
    });
  }

  containerInspect(id: string, signal?: AbortSignal): Promise<ContainerInspect> {
    return this.call(signal, () =>
      this.api.getContainer(id).inspect(clean({ abortSignal: signal }) as Docker.ContainerInspectOptions),
    );
  }

  containerDiff(id: string, signal?: AbortSignal): Promise<FilesystemChange[]> {
    return this.call(signal, async () => {
      const changes = (await this.api.getContainer(id).changes(clean({ abortSignal: signal }) as object)) as unknown;
      return Array.isArray(changes) ? (changes as FilesystemChange[]) : [];
    });
  }

  containerTop(id: string, psArgs: string[] = [], signal?: AbortSignal): Promise<ContainerTop> {
    return this.call(signal, async () => {
      const options: Record<string, unknown> = { abortSignal: signal };
      if (psArgs.length > 0) {
        options.ps_args = psArgs.join(' ');
      }
      const top = (await this.api.getContainer(id).top(clean(options))) as Partial<ContainerTop>;
      return { Titles: top.Titles ?? [], Processes: top.Processes ?? [] };
    });
  }

  /** `ContainerStats(ctx, id, false)`: one stats sample as parsed JSON. */
  containerStats(id: string, signal?: AbortSignal): Promise<Docker.ContainerStats> {
    return this.call(signal, () =>
      this.api.getContainer(id).stats(clean({ stream: false as const, abortSignal: signal }) as { stream: false }),
    );
  }

  /** `ContainerStatsOneShot`: one sample without waiting for a CPU delta. */
  containerStatsOneShot(id: string, signal?: AbortSignal): Promise<Docker.ContainerStats> {
    return this.call(signal, () =>
      this.api.getContainer(id).stats(
        clean({ stream: false as const, 'one-shot': true, abortSignal: signal }) as {
          stream: false;
          'one-shot': boolean;
        },
      ),
    );
  }

  containerCommit(id: string, options: CommitOptions, signal?: AbortSignal): Promise<{ id: string }> {
    return this.call(signal, async () => {
      const { repo, tag } = splitReference(options.reference ?? '');
      const query: Record<string, unknown> = {
        comment: options.comment ?? '',
        author: options.author ?? '',
        pause: options.pause ?? false,
        abortSignal: signal,
      };
      if (repo !== '') {
        query.repo = repo;
      }
      if (tag !== '') {
        query.tag = tag;
      }
      const result = (await this.api.getContainer(id).commit(clean(query))) as { Id?: string; id?: string };
      return { id: result.Id ?? result.id ?? '' };
    });
  }

  containerKill(id: string, signalName: string, signal?: AbortSignal): Promise<void> {
    return this.call(signal, async () => {
      await this.api.getContainer(id).kill(clean({ signal: signalName, abortSignal: signal }) as object);
    });
  }

  /** Waits for the container to reach `condition` (`not-running` by default). */
  containerWait(id: string, condition = '', signal?: AbortSignal): Promise<{ statusCode: number }> {
    return this.call(signal, async () => {
      const options: Record<string, unknown> = { abortSignal: signal };
      if (condition !== '') {
        options.condition = condition;
      }
      const result = (await this.api.getContainer(id).wait(clean(options))) as { StatusCode?: number };
      return { statusCode: result.StatusCode ?? 0 };
    });
  }

  // Exec

  execCreate(containerId: string, config: ExecConfig, signal?: AbortSignal): Promise<{ id: string }> {
    return this.call(signal, async () => {
      const exec = await this.api
        .getContainer(containerId)
        .exec(clean({ ...config, abortSignal: signal }) as Docker.ExecCreateOptions);
      return { id: exec.id };
    });
  }

  /** Starts the exec and returns the hijacked connection (raw when `tty`, multiplexed otherwise). */
  execAttach(execId: string, options: { tty?: boolean; stdin?: boolean }, signal?: AbortSignal): Promise<Duplex> {
    return this.call(signal, async () => {
      const stream = (await this.api.getExec(execId).start(
        clean({
          hijack: true,
          stdin: options.stdin ?? false,
          Tty: options.tty ?? false,
          abortSignal: signal,
        }) as Docker.ExecStartOptions,
      )) as Duplex;
      return stream;
    });
  }

  execInspect(execId: string, signal?: AbortSignal): Promise<ExecInspect> {
    return this.call(signal, async () => {
      const info = (await this.api.getExec(execId).inspect(clean({ abortSignal: signal }) as object)) as {
        ExitCode?: number | null;
        Running?: boolean;
      };
      return { ExitCode: info.ExitCode ?? 0, Running: info.Running ?? false };
    });
  }

  // Images

  imageList(options: { all?: boolean; filters?: Filters } = {}, signal?: AbortSignal): Promise<ImageSummary[]> {
    return this.call(signal, () =>
      this.api.listImages(
        clean({
          all: options.all ?? false,
          filters: options.filters ? JSON.stringify(options.filters) : undefined,
          abortSignal: signal,
        }) as Docker.ListImagesOptions,
      ),
    );
  }

  /** Starts a pull and returns the JSON progress stream. */
  imagePull(reference: string, signal?: AbortSignal): Promise<Readable> {
    return this.call(signal, async () => (await this.api.pull(reference, clean({ abortSignal: signal }))) as Readable);
  }

  imageRemove(
    reference: string,
    options: { force?: boolean; pruneChildren?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<void> {
    return this.call(signal, async () => {
      await this.api.getImage(reference).remove(
        clean({
          force: options.force ?? false,
          noprune: !(options.pruneChildren ?? true),
          abortSignal: signal,
        }) as object,
      );
    });
  }

  imageInspect(reference: string, signal?: AbortSignal): Promise<ImageInspect> {
    return this.call(signal, () => this.api.getImage(reference).inspect(clean({ abortSignal: signal }) as object));
  }

  /** `ImageSave`: a tar stream with the images. */
  imageSave(references: string[], signal?: AbortSignal): Promise<Readable> {
    return this.call(signal, async () => {
      if (references.length === 1) {
        return (await this.api.getImage(references[0] as string).get()) as Readable;
      }
      return (await (this.api as unknown as LooseDocker).getImages({ names: references })) as Readable;
    });
  }

  /** `ImageTag`: adds the `target` reference (`repo:tag`) to the `source` image. */
  imageTag(source: string, target: string, signal?: AbortSignal): Promise<void> {
    return this.call(signal, async () => {
      const { repo, tag } = splitReference(target);
      await this.api
        .getImage(source)
        .tag(clean({ repo, tag: tag || undefined, abortSignal: signal }) as Docker.ImageTagOptions);
    });
  }

  /** `ImageLoad`: loads a tar stream; resolves with the daemon's response body. */
  imageLoad(input: NodeJS.ReadableStream, quiet: boolean, signal?: AbortSignal): Promise<Buffer> {
    return this.call(signal, async () => {
      const response = (await this.api.loadImage(
        input,
        clean({ quiet, abortSignal: signal }) as object,
      )) as NodeJS.ReadableStream;
      return readAll(response);
    });
  }

  /** `ImageBuild`: sends the build context tar and returns the JSON message stream. */
  imageBuild(context: NodeJS.ReadableStream, options: ImageBuildOptions, signal?: AbortSignal): Promise<Readable> {
    return this.call(signal, async () => {
      const buildOptions: Record<string, unknown> = {
        dockerfile: options.dockerfile ?? 'Dockerfile',
        nocache: options.noCache ?? false,
        rm: options.remove ?? true,
        forcerm: options.forceRemove ?? false,
        q: options.suppressOutput ?? false,
        abortSignal: signal,
      };
      if (options.tags && options.tags.length > 0) {
        buildOptions.t = options.tags;
      }
      return (await this.api.buildImage(context, clean(buildOptions))) as Readable;
    });
  }

  // Networks

  networkList(options: { filters?: Filters } = {}, signal?: AbortSignal): Promise<NetworkSummary[]> {
    return this.call(signal, () =>
      this.api.listNetworks(
        clean({
          filters: options.filters ? JSON.stringify(options.filters) : undefined,
          abortSignal: signal,
        }) as Docker.NetworkListOptions,
      ),
    );
  }

  networkCreate(name: string, options: NetworkCreateOptions, signal?: AbortSignal): Promise<{ id: string }> {
    return this.call(signal, async () => {
      const network = await this.api.createNetwork(
        clean({ Name: name, ...options, abortSignal: signal }) as Docker.NetworkCreateOptions,
      );
      return { id: network.id };
    });
  }

  networkRemove(id: string, signal?: AbortSignal): Promise<void> {
    return this.call(signal, async () => {
      await this.api.getNetwork(id).remove(clean({ abortSignal: signal }) as object);
    });
  }

  networkInspect(id: string, signal?: AbortSignal): Promise<NetworkSummary> {
    return this.call(
      signal,
      async () => (await (this.api.getNetwork(id) as unknown as LooseNetwork).inspect({})) as NetworkSummary,
    );
  }

  networkConnect(
    networkId: string,
    containerId: string,
    endpoint: EndpointSettings | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.call(signal, async () => {
      await this.api
        .getNetwork(networkId)
        .connect(clean({ Container: containerId, EndpointConfig: endpoint, abortSignal: signal }) as object);
    });
  }

  networkDisconnect(networkId: string, containerId: string, force: boolean, signal?: AbortSignal): Promise<void> {
    return this.call(signal, async () => {
      await this.api
        .getNetwork(networkId)
        .disconnect(clean({ Container: containerId, Force: force, abortSignal: signal }) as object);
    });
  }
}
