import { errorMessage } from '@/common/errors';
import { isValidDuration } from '@/common/duration';
import { sha256Hex } from '@/common/format';
import { ConfigError } from '@/config/errors';
import { NetworkConfig, parsePortBinding } from '@/config/network';
import { Script } from '@/config/scripts';
import { SetupConfig } from '@/config/setup';

/** One entry of `mounts:` (a bind mount). */
export interface MountConfig {
  source: string;
  target: string;
  readOnly?: boolean;
}

/** `resources:` limits. */
export interface ResourceConfig {
  memory?: string;
  cpus?: string;
  pids?: number;
}

/** `process:` handling (init process, orphan cleanup). */
export interface ProcessConfig {
  init?: boolean;
  killOnExit?: boolean;
  gracePeriod?: string;
  cleanupOrphans?: boolean;
  orphanTimeout?: string;
}

/** `isolation:` (`mode: branch` gives every git branch its own container). */
export interface IsolationConfig {
  mode?: string;
  sharedCache?: boolean;
}

/** `sandbox:` options. */
export interface SandboxConfig {
  enabled?: boolean;
  network?: boolean;
  readOnlyRoot?: boolean;
  mountMode?: string;
  seccompProfile?: string;
  timeout?: string;
}

/** A development service such as an LSP or DAP server. */
export interface ServiceConfig {
  name?: string;
  command?: string;
  port?: number;
}

/** `dev:` services exposed with `--dev`. */
export interface DevConfig {
  lsp?: ServiceConfig;
  dap?: ServiceConfig;
}

type ConfigFields = Pick<
  Config,
  | 'image'
  | 'workdir'
  | 'dockerfile'
  | 'dockerfileInline'
  | 'setup'
  | 'mounts'
  | 'network'
  | 'ports'
  | 'env'
  | 'resources'
  | 'process'
  | 'isolation'
  | 'idleTimeout'
  | 'scripts'
  | 'sandbox'
  | 'watchFiles'
  | 'dev'
  | 'projectDir'
  | 'presetName'
>;

/**
 * The `.drun.yaml` configuration (Go `config.Config`). Fields default to Go's zero values;
 * optional sections are `undefined` where Go has a nil pointer.
 */
export class Config {
  image = '';
  workdir = '';
  dockerfile = '';
  dockerfileInline = '';
  setup?: SetupConfig;
  mounts: MountConfig[] = [];
  network?: NetworkConfig;
  ports: string[] = [];
  env: string[] = [];
  resources?: ResourceConfig;
  process?: ProcessConfig;
  isolation?: IsolationConfig;
  idleTimeout = '';
  scripts: Record<string, Script> = {};
  sandbox?: SandboxConfig;
  watchFiles: string[] = [];
  dev?: DevConfig;

  /** Not read from YAML: the directory the config was loaded for. */
  projectDir = '';
  /** Not read from YAML: the preset applied by auto-detection. */
  presetName = '';

  constructor(init: Partial<ConfigFields> = {}) {
    Object.assign(this, init);
  }

  /** A shallow copy (Go's struct copy `result := *cfg`). */
  clone(): Config {
    return new Config({ ...this });
  }

  applyDefaults(): void {
    if (this.workdir === '') {
      this.workdir = '/workspace';
    }
    if (!this.process) {
      this.process = {
        init: true,
        killOnExit: true,
        gracePeriod: '5s',
        cleanupOrphans: true,
        orphanTimeout: '30s',
      };
    }
    if (!this.isolation) {
      this.isolation = { mode: 'branch', sharedCache: true };
    }
    if (this.idleTimeout === '') {
      this.idleTimeout = '30m';
    }
    if (!this.network) {
      this.network = new NetworkConfig({ mode: 'bridge' });
    }
  }

  validate(): void {
    let exclusiveCount = 0;
    if (this.dockerfile !== '') {
      exclusiveCount++;
    }
    if (this.dockerfileInline !== '') {
      exclusiveCount++;
    }
    if (this.setup?.hasContent()) {
      exclusiveCount++;
    }
    if (exclusiveCount > 1) {
      throw new ConfigError(
        'dockerfile/dockerfile_inline/setup',
        'options are mutually exclusive - only one can be specified',
      );
    }

    this.network?.validate();
    this.setup?.validate();

    for (const [name, script] of Object.entries(this.scripts)) {
      script.validate(name);
    }

    for (const port of this.ports) {
      try {
        parsePortBinding(port);
      } catch (err) {
        throw new ConfigError('ports', errorMessage(err));
      }
    }

    if (this.idleTimeout !== '' && !isValidDuration(this.idleTimeout)) {
      throw new ConfigError('idle_timeout', 'invalid duration format');
    }

    if (this.process) {
      if (this.process.gracePeriod && !isValidDuration(this.process.gracePeriod)) {
        throw new ConfigError('process.grace_period', 'invalid duration format');
      }
      if (this.process.orphanTimeout && !isValidDuration(this.process.orphanTimeout)) {
        throw new ConfigError('process.orphan_timeout', 'invalid duration format');
      }
    }
  }

  /** Hash of the fields that affect the built image (env and ports are excluded). */
  hash(): string {
    const parts: string[] = [this.image, this.workdir, this.dockerfile, this.dockerfileInline];
    if (this.setup) {
      parts.push(this.setup.hash());
    }
    for (const mount of this.mounts) {
      parts.push(mount.source, mount.target);
    }
    if (this.resources) {
      parts.push(this.resources.memory ?? '', this.resources.cpus ?? '');
    }
    return sha256Hex(...parts).slice(0, 16);
  }
}

/** `config.NewConfig()`: an empty config with defaults applied. */
export function newConfig(): Config {
  const cfg = new Config();
  cfg.applyDefaults();
  return cfg;
}
