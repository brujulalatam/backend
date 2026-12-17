import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { MILLISECOND } from '@/common/duration';
import { errorMessage, wrapError } from '@/common/errors';
import { sha256Hex } from '@/common/format';
import type { Writer } from '@/common/writer';
import type { Config } from '@/config/config';
import type { DockerClient } from '@/runtime/docker-client';
import { CacheEntry, type Cache } from '@/build/cache';
import { createBuildContext } from '@/build/context';
import { generateDockerfile } from '@/build/dockerfile';

/** The Docker operations the builder needs. */
export type BuildClient = Pick<DockerClient, 'imageBuild'>;

type BuildOptionsFields = Pick<BuildOptions, 'noCache' | 'forceBuild' | 'output' | 'tags'>;

/** Options of `Builder.build`. */
export class BuildOptions {
  noCache = false;
  forceBuild = false;
  output?: Writer;
  tags: string[] = [];

  constructor(init: Partial<BuildOptionsFields> = {}) {
    Object.assign(this, init);
  }

  /** Streams build progress to `output`. */
  withOutput(output: Writer): this {
    this.output = output;
    return this;
  }

  /** Tags the built image. */
  withTags(...tags: string[]): this {
    this.tags = [...this.tags, ...tags];
    return this;
  }

  withNoCache(noCache = true): this {
    this.noCache = noCache;
    return this;
  }

  withForceBuild(forceBuild = true): this {
    this.forceBuild = forceBuild;
    return this;
  }
}

/** Empty build options (no output, no tags), to be refined with the `with*` builders. */
export function newBuildOptions(): BuildOptions {
  return new BuildOptions();
}

/** Result of `Builder.build`. */
export interface BuildResult {
  imageId: string;
  buildKey: string;
  cached: boolean;
  /** Nanoseconds. */
  duration?: number;
  dockerfile?: string;
}

/** Result of `Builder.dryRun`. */
export interface DryRunResult {
  dockerfile: string;
  buildKey: string;
  cached: boolean;
  imageId?: string;
}

/** Builds project images from a config, reusing cached builds by build key. */
export class Builder {
  constructor(
    private readonly client: BuildClient | null | undefined,
    private readonly cache: Cache | null | undefined,
  ) {}

  generateDockerfile(cfg: Config): string {
    return generateDockerfile(cfg);
  }

  /** `drun-` + the first hex characters of the config hash (24 characters in total). */
  generateBuildKey(cfg: Config): string {
    const parts = [cfg.hash()];
    if (cfg.dockerfileInline !== '') {
      parts.push(cfg.dockerfileInline);
    }
    return `drun-${sha256Hex(...parts)}`.slice(0, 24);
  }

  isCached(cfg: Config, signal?: AbortSignal): { cached: boolean; imageId: string } {
    if (!this.cache) {
      return { cached: false, imageId: '' };
    }
    let entry: CacheEntry | undefined;
    try {
      entry = this.cache.get(this.generateBuildKey(cfg), signal);
    } catch {
      return { cached: false, imageId: '' };
    }
    if (!entry) {
      return { cached: false, imageId: '' };
    }
    return { cached: true, imageId: entry.imageId };
  }

  dryRun(cfg: Config, signal?: AbortSignal): DryRunResult {
    let dockerfile: string;
    try {
      dockerfile = this.generateDockerfile(cfg);
    } catch (err) {
      throw wrapError('failed to generate Dockerfile', err);
    }
    const buildKey = this.generateBuildKey(cfg);
    const { cached, imageId } = this.isCached(cfg, signal);
    return { dockerfile, buildKey, cached, imageId };
  }

  async build(cfg: Config, optsInput?: BuildOptions | null, signal?: AbortSignal): Promise<BuildResult> {
    const opts = optsInput ?? new BuildOptions({ output: process.stdout });
    const startTime = Date.now();
    const elapsed = (): number => (Date.now() - startTime) * MILLISECOND;

    const buildKey = this.generateBuildKey(cfg);
    if (!opts.forceBuild && this.cache) {
      let entry: CacheEntry | undefined;
      try {
        entry = this.cache.get(buildKey, signal);
      } catch {
        entry = undefined;
      }
      if (entry) {
        return { imageId: entry.imageId, buildKey, cached: true, duration: elapsed() };
      }
    }

    let dockerfile: string;
    try {
      dockerfile = this.generateDockerfile(cfg);
    } catch (err) {
      throw wrapError('failed to generate Dockerfile', err);
    }

    if (!this.client) {
      throw new Error('no Docker client available');
    }

    let imageId: string;
    try {
      imageId = await this.buildImage(this.client, cfg, dockerfile, opts, signal);
    } catch (err) {
      throw wrapError('build failed', err);
    }

    if (this.cache) {
      const now = new Date();
      try {
        this.cache.put(new CacheEntry({ key: buildKey, imageId, createdAt: now, lastUsed: new Date(now) }), signal);
      } catch (err) {
        opts.output?.write(`Warning: failed to cache build: ${errorMessage(err)}\n`);
      }
    }

    return { imageId, buildKey, cached: false, duration: elapsed(), dockerfile };
  }

  private async buildImage(
    client: BuildClient,
    cfg: Config,
    dockerfile: string,
    opts: BuildOptions,
    signal?: AbortSignal,
  ): Promise<string> {
    let context: Buffer;
    try {
      context = await createBuildContext(dockerfile, cfg.projectDir);
    } catch (err) {
      throw wrapError('failed to create build context', err);
    }

    let body: NodeJS.ReadableStream;
    try {
      body = await client.imageBuild(
        Readable.from([context]),
        {
          dockerfile: 'Dockerfile',
          tags: opts.tags,
          noCache: opts.noCache,
          remove: true,
          forceRemove: true,
          suppressOutput: false,
        },
        signal,
      );
    } catch (err) {
      throw wrapError('failed to start image build', err);
    }

    return parseBuildOutput(body, opts.output);
  }

  invalidateCache(cfg: Config, signal?: AbortSignal): void {
    if (!this.cache) {
      return;
    }
    this.cache.delete(this.generateBuildKey(cfg), signal);
  }

  /** Removes cache entries unused for more than `maxAge` nanoseconds. */
  cleanupCache(maxAge: number, signal?: AbortSignal): number {
    if (!this.cache) {
      return 0;
    }
    return this.cache.cleanup(maxAge, signal);
  }
}

interface BuildMessage {
  stream?: unknown;
  status?: unknown;
  error?: unknown;
  errorDetail?: unknown;
  aux?: unknown;
}

/** Decodes one JSON line like Go's `json.Unmarshal` into `buildMessage`; `undefined` when Go would fail. */
function decodeBuildMessage(line: string): { stream: string; status: string; error: string; aux: unknown } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (value === null) {
    return { stream: '', status: '', error: '', aux: undefined };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const msg = value as BuildMessage;
  const str = (field: unknown): string | undefined =>
    field === undefined || field === null ? '' : typeof field === 'string' ? field : undefined;

  const stream = str(msg.stream);
  const status = str(msg.status);
  let error = str(msg.error);
  if (stream === undefined || status === undefined || error === undefined) {
    return undefined;
  }
  if (msg.errorDetail !== undefined && msg.errorDetail !== null) {
    if (typeof msg.errorDetail !== 'object' || Array.isArray(msg.errorDetail)) {
      return undefined;
    }
    const detail = msg.errorDetail as { message?: unknown };
    const message = str(detail.message);
    if (message === undefined) {
      return undefined;
    }
    if (error !== '' && message !== '') {
      error = message;
    }
  }
  return { stream, status, error, aux: msg.aux };
}

/**
 * Reads the JSON message stream of an image build: writes `stream`/`status` text to `output`,
 * fails on an `error` message and returns the image ID from the `aux` message. Malformed lines
 * are skipped.
 */
export function parseBuildOutput(
  body: NodeJS.ReadableStream | string | Buffer,
  output?: Writer | null,
): Promise<string> {
  const stream: NodeJS.ReadableStream =
    typeof body === 'string' || Buffer.isBuffer(body) ? Readable.from([Buffer.from(body)]) : body;

  return new Promise((resolve, reject) => {
    let imageId = '';
    let pending = '';
    let settled = false;
    const decoder = new StringDecoder('utf8');

    const finish = (err?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      stream.removeListener('data', onData);
      if (err) {
        reject(err);
      } else if (imageId === '') {
        reject(new Error('build completed but no image ID found in output'));
      } else {
        resolve(imageId);
      }
    };

    /** Returns an error to stop reading, like Go returning from the scan loop. */
    const handleLine = (rawLine: string): Error | undefined => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const msg = decodeBuildMessage(line);
      if (!msg) {
        return undefined;
      }
      if (msg.error !== '') {
        return new Error(`build error: ${msg.error}`);
      }
      if (msg.stream !== '' && output) {
        output.write(msg.stream);
      }
      if (msg.status !== '' && output) {
        output.write(`${msg.status}\n`);
      }
      if (msg.aux !== undefined) {
        const aux = msg.aux as { ID?: unknown } | null;
        if (aux && typeof aux === 'object' && !Array.isArray(aux) && typeof aux.ID === 'string' && aux.ID !== '') {
          imageId = aux.ID;
        }
      }
      return undefined;
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        const err = handleLine(line);
        if (err) {
          finish(err);
          (stream as Partial<Readable>).destroy?.();
          return;
        }
        newline = pending.indexOf('\n');
      }
    };

    const onEnd = (): void => {
      if (settled) {
        return;
      }
      pending += decoder.end();
      if (pending !== '') {
        const err = handleLine(pending);
        pending = '';
        if (err) {
          finish(err);
          return;
        }
      }
      finish();
    };

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('close', onEnd);
    stream.on('error', (err: Error) => finish(wrapError('failed to read build output', err)));
  });
}
