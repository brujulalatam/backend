import { statSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Which Docker-compatible runtime was found. */
export const RuntimeType = {
  OrbStack: 'orbstack',
  Colima: 'colima',
  DockerDesktop: 'docker-desktop',
  Custom: 'custom',
  Unknown: 'unknown',
} as const;
export type RuntimeType = (typeof RuntimeType)[keyof typeof RuntimeType];

/** `runtime.ErrRuntimeNotFound`. */
export class RuntimeNotFoundError extends Error {
  constructor() {
    super('no container runtime found');
    this.name = 'RuntimeNotFoundError';
  }
}

/** A detected Docker endpoint. */
export interface Runtime {
  type: RuntimeType;
  socketPath: string;
  /** Docker host URL (`unix:///var/run/docker.sock`, `npipe:////./pipe/docker_engine`, `tcp://...`). */
  host: string;
}

export interface DetectOptions {
  /** Ignore `DOCKER_HOST`. */
  skipEnv?: boolean;
  orbStackSocket?: string;
  colimaSocket?: string;
  dockerDesktopSocket?: string;
  /**
   * Windows named pipe of Docker Desktop, checked on Windows after the Unix sockets
   * (an addition to the Go detector, which only knew Unix sockets).
   */
  dockerDesktopPipe?: string;
  /** Platform to detect for (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

const SOCKET_TIMEOUT_MS = 100;

export const DEFAULT_WINDOWS_PIPE = '//./pipe/docker_engine';

/** Default socket paths per runtime type. */
export function defaultSocketPaths(): Record<'orbstack' | 'colima' | 'docker-desktop', string> {
  const home = homedir();
  return {
    orbstack: join(home, '.orbstack', 'run', 'docker.sock'),
    colima: join(home, '.colima', 'default', 'docker.sock'),
    'docker-desktop': '/var/run/docker.sock',
  };
}

/**
 * Finds a Docker endpoint: `DOCKER_HOST`, then the OrbStack, Colima and Docker Desktop sockets,
 * then (on Windows) the Docker Desktop named pipe.
 */
export class Detector {
  private readonly opts: Required<DetectOptions>;

  constructor(opts: DetectOptions = {}) {
    const defaults = defaultSocketPaths();
    this.opts = {
      skipEnv: opts.skipEnv ?? false,
      orbStackSocket: opts.orbStackSocket || defaults.orbstack,
      colimaSocket: opts.colimaSocket || defaults.colima,
      dockerDesktopSocket: opts.dockerDesktopSocket || defaults['docker-desktop'],
      dockerDesktopPipe: opts.dockerDesktopPipe || DEFAULT_WINDOWS_PIPE,
      platform: opts.platform ?? process.platform,
    };
  }

  get options(): Readonly<Required<DetectOptions>> {
    return this.opts;
  }

  async detect(_signal?: AbortSignal): Promise<Runtime> {
    const all = await this.collect(true);
    const first = all[0];
    if (!first) {
      throw new RuntimeNotFoundError();
    }
    return first;
  }

  async detectAll(_signal?: AbortSignal): Promise<Runtime[]> {
    const all = await this.collect(false);
    if (all.length === 0) {
      throw new RuntimeNotFoundError();
    }
    return all;
  }

  private async collect(firstOnly: boolean): Promise<Runtime[]> {
    const runtimes: Runtime[] = [];

    if (!this.opts.skipEnv) {
      const host = process.env.DOCKER_HOST;
      if (host) {
        runtimes.push({ type: RuntimeType.Custom, socketPath: '', host });
        if (firstOnly) {
          return runtimes;
        }
      }
    }

    const sockets: Array<[RuntimeType, string]> = [
      [RuntimeType.OrbStack, this.opts.orbStackSocket],
      [RuntimeType.Colima, this.opts.colimaSocket],
      [RuntimeType.DockerDesktop, this.opts.dockerDesktopSocket],
    ];
    for (const [type, path] of sockets) {
      if (await isSocketAccessible(path)) {
        runtimes.push({ type, socketPath: path, host: `unix://${path}` });
        if (firstOnly) {
          return runtimes;
        }
      }
    }

    if (this.opts.platform === 'win32' && (await isPipeAccessible(this.opts.dockerDesktopPipe))) {
      runtimes.push({
        type: RuntimeType.DockerDesktop,
        socketPath: this.opts.dockerDesktopPipe,
        host: `npipe://${this.opts.dockerDesktopPipe}`,
      });
    }

    return runtimes;
  }
}

/** True when `path` is a Unix socket that accepts a connection within 100 ms. */
export async function isSocketAccessible(path: string): Promise<boolean> {
  try {
    if (!statSync(path).isSocket()) {
      return false;
    }
  } catch {
    return false;
  }
  return canConnect(path);
}

/** True when the Windows named pipe accepts a connection within 100 ms. */
export function isPipeAccessible(pipe: string): Promise<boolean> {
  return canConnect(pipe.replace(/\//g, '\\'));
}

function canConnect(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), SOCKET_TIMEOUT_MS);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
