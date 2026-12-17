import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { wrapError } from '@/common/errors';
import { Config, newConfig } from '@/config/config';
import { decodeConfig } from '@/config/decode';
import { Detector } from '@/config/detect';
import { loadPreset } from '@/config/presets';

export type EnvLookup = (name: string) => string | undefined;

/**
 * Default `${VAR}` lookup: the process environment. `HOME` falls back to the OS home directory
 * because Windows shells usually leave it unset, and the presets mount `${HOME}/...` caches.
 */
export function defaultEnvLookup(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined && name === 'HOME') {
    return homedir();
  }
  return value;
}

export interface LoaderOptions {
  /** Explicit config file instead of searching the project directory. */
  configPath?: string;
  /** Environment lookup used for `${VAR}` expansion (defaults to `process.env`). */
  envLookup?: EnvLookup;
}

/** Go `config.LoaderOption`. */
export type LoaderOption = (options: LoaderOptions) => void;

/** Load this file instead of searching the project directory for `.drun.yaml`. */
export function withConfigPath(path: string): LoaderOption {
  return (options) => {
    options.configPath = path;
  };
}

/** Use a custom environment lookup for `${VAR}` expansion. */
export function withEnvLookup(fn: EnvLookup): LoaderOption {
  return (options) => {
    options.envLookup = fn;
  };
}

const CONFIG_CANDIDATES = ['.drun.yaml', '.drun.yml', 'drun.yaml', 'drun.yml'];

/**
 * Builds the effective config: defaults, then the detected language preset, then the project's
 * `.drun.yaml`, then `${VAR}` expansion, defaults again and validation.
 */
export class Loader {
  private readonly configPath: string;
  private readonly envLookup: EnvLookup;

  constructor(
    private readonly projectDir: string,
    ...opts: LoaderOption[]
  ) {
    const options: LoaderOptions = {};
    for (const opt of opts) {
      opt(options);
    }
    this.configPath = options.configPath ?? '';
    this.envLookup = options.envLookup ?? defaultEnvLookup;
  }

  load(): Config {
    let cfg = newConfig();
    cfg.projectDir = this.projectDir;

    const lang = new Detector(this.projectDir).detect();
    if (lang !== '') {
      try {
        const preset = decodeConfig(loadPreset(lang));
        cfg = mergeConfigs(cfg, preset);
        cfg.presetName = lang;
      } catch {
        // A broken preset is ignored, like the Go loader does.
      }
    }

    let projectCfg: Config | undefined;
    try {
      projectCfg = this.loadProjectConfig();
    } catch (err) {
      throw wrapError('failed to load project config', err);
    }
    if (projectCfg) {
      cfg = mergeConfigs(cfg, projectCfg);
    }

    this.expandEnvVars(cfg);
    cfg.projectDir = this.projectDir;
    cfg.applyDefaults();
    cfg.validate();
    return cfg;
  }

  private loadProjectConfig(): Config | undefined {
    let configPath = this.configPath;
    if (configPath === '') {
      for (const candidate of CONFIG_CANDIDATES) {
        const path = join(this.projectDir, candidate);
        if (pathExists(path)) {
          configPath = path;
          break;
        }
      }
    }
    if (configPath === '') {
      return undefined;
    }

    let data: string;
    try {
      data = readFileSync(configPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }

    try {
      return decodeConfig(data);
    } catch (err) {
      throw wrapError('failed to parse YAML', err);
    }
  }

  private expandEnvVars(cfg: Config): void {
    const expand = (value: string): string =>
      value.replace(/\$\{([^}]+)\}/g, (match: string, name: string) => this.envLookup(name) ?? match);

    cfg.env = cfg.env.map(expand);
    cfg.image = expand(cfg.image);
    cfg.mounts = cfg.mounts.map((mount) => ({ ...mount, source: expand(mount.source) }));
  }
}

function pathExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Overlays `src` on `dst`: scalars and sections replace, `ports` and `env` append, `scripts`
 * merge by name.
 */
export function mergeConfigs(dst: Config, src: Config): Config {
  const result = dst.clone();

  if (src.image !== '') {
    result.image = src.image;
  }
  if (src.workdir !== '') {
    result.workdir = src.workdir;
  }
  if (src.dockerfile !== '') {
    result.dockerfile = src.dockerfile;
  }
  if (src.dockerfileInline !== '') {
    result.dockerfileInline = src.dockerfileInline;
  }
  if (src.setup) {
    result.setup = src.setup;
  }
  if (src.mounts.length > 0) {
    result.mounts = src.mounts;
  }
  if (src.network) {
    result.network = src.network;
  }
  if (src.ports.length > 0) {
    result.ports = [...result.ports, ...src.ports];
  }
  if (src.env.length > 0) {
    result.env = [...result.env, ...src.env];
  }
  if (src.resources) {
    result.resources = src.resources;
  }
  if (src.process) {
    result.process = src.process;
  }
  if (src.isolation) {
    result.isolation = src.isolation;
  }
  if (src.idleTimeout !== '') {
    result.idleTimeout = src.idleTimeout;
  }
  if (Object.keys(src.scripts).length > 0) {
    result.scripts = { ...result.scripts, ...src.scripts };
  }
  if (src.sandbox) {
    result.sandbox = src.sandbox;
  }
  if (src.watchFiles.length > 0) {
    result.watchFiles = src.watchFiles;
  }
  if (src.dev) {
    result.dev = src.dev;
  }
  return result;
}
