import { statSync } from 'node:fs';
import { wrapError } from '@/common/errors';
import type { Config } from '@/config/config';
import { Loader, withConfigPath } from '@/config/loader';
import type { BackendType, RuntimeBackend } from '@/runtime/backend';
import { newClient, type RuntimeClient } from '@/runtime/client';
import { Detector, type Runtime } from '@/runtime/detect';

/** The persistent (global) flags of the root command. */
export class GlobalOptions {
  configPath = '';
  verbose = false;
  quiet = false;
  image = '';
  network: string[] = [];
  hostNetwork = false;
  ports: string[] = [];
  env: string[] = [];
  sandbox = false;
  rebuild = false;
  noCache = false;
  /** Dev mode: expose the LSP/DAP ports. */
  dev = false;
  /** Runtime backend: docker, sandbox, vz (macOS), firecracker (Linux). */
  runtime = '';
}

export function newGlobalOptions(): GlobalOptions {
  return new GlobalOptions();
}

/** Creates runtime backends for `--runtime` (implemented by `RuntimeService`). */
export interface BackendFactory {
  newBackend(runtime: string, signal?: AbortSignal): Promise<RuntimeBackend>;
  listAvailableBackends(signal?: AbortSignal): Promise<BackendType[]>;
}

/**
 * State shared by every command for one invocation (Go `cli.AppContext`): the parsed global
 * options, the loaded `.drun.yaml` and the detected container runtime.
 */
export class AppContext {
  options: GlobalOptions = newGlobalOptions();
  config: Config | undefined;
  runtime: Runtime | undefined;
  detector: Detector | undefined;

  constructor(private readonly backends?: BackendFactory) {}

  withOptions(opts: GlobalOptions): this {
    this.options = opts;
    return this;
  }

  /**
   * Go `initializeContext` (the root's `PersistentPreRunE`): detects the runtime (keeping going
   * without one) and loads the config. With `--config` a load error is fatal; without it the
   * config of the current directory is loaded and errors are ignored.
   */
  async initialize(opts: GlobalOptions, signal?: AbortSignal): Promise<void> {
    this.options = opts;

    const detector = new Detector();
    try {
      this.runtime = await detector.detect(signal);
    } catch {
      this.runtime = undefined;
    }
    this.detector = detector;

    if (opts.configPath !== '') {
      try {
        this.config = configLoader(opts.configPath).load();
      } catch (err) {
        throw wrapError('failed to load config', err);
      }
      return;
    }

    try {
      this.config = new Loader(process.cwd()).load();
    } catch {
      this.config = undefined;
    }
  }

  /** A client for the detected runtime. */
  async newClient(signal?: AbortSignal): Promise<RuntimeClient> {
    if (!this.runtime) {
      throw new Error('no container runtime available');
    }
    return newClient({ runtime: this.runtime }, signal);
  }

  /** A runtime backend from `--runtime`, or the best available one. */
  newBackend(signal?: AbortSignal): Promise<RuntimeBackend> {
    if (!this.backends) {
      return Promise.reject(new Error('no runtime backend available: backend factory not configured'));
    }
    return this.backends.newBackend(this.options.runtime, signal);
  }

  /** All runtime backends available on this platform. */
  listAvailableBackends(signal?: AbortSignal): Promise<BackendType[]> {
    return this.backends ? this.backends.listAvailableBackends(signal) : Promise.resolve([]);
  }
}

/**
 * The loader for `--config <path>`. Go passed the path to `NewLoader` as the project directory,
 * which only works for a directory; a file is now loaded as the config of the current directory.
 */
function configLoader(path: string): Loader {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(path).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (isDirectory) {
    return new Loader(path);
  }
  return new Loader(process.cwd(), withConfigPath(path));
}

export function newAppContext(backends?: BackendFactory): AppContext {
  return new AppContext(backends);
}
