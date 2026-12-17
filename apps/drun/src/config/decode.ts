import { parse } from 'yaml';
import { Config, type DevConfig, type MountConfig, type ServiceConfig } from '@/config/config';
import { NetworkConfig } from '@/config/network';
import { Script } from '@/config/scripts';
import { DepsConfig, SetupConfig, SetupStep } from '@/config/setup';

/**
 * Decodes `.drun.yaml` the way Go's `yaml.v3` unmarshals into `config.Config`: snake_case keys,
 * unknown keys ignored, null keeps the zero value, scalars are accepted for string fields and
 * every type mismatch is collected into one "unmarshal errors" error.
 */

type Raw = Record<string, unknown>;

export class YamlDecodeError extends Error {
  constructor(readonly problems: string[]) {
    super(`yaml: unmarshal errors:\n  ${problems.join('\n  ')}`);
    this.name = 'YamlDecodeError';
  }
}

function yamlTag(value: unknown): string {
  if (value === null || value === undefined) {
    return '!!null';
  }
  if (typeof value === 'boolean') {
    return '!!bool';
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? '!!int' : '!!float';
  }
  if (typeof value === 'string') {
    return '!!str';
  }
  if (Array.isArray(value)) {
    return '!!seq';
  }
  return '!!map';
}

const YAML11_TRUE = new Set(['y', 'Y', 'yes', 'Yes', 'YES', 'on', 'On', 'ON', 'true', 'True', 'TRUE']);
const YAML11_FALSE = new Set(['n', 'N', 'no', 'No', 'NO', 'off', 'Off', 'OFF', 'false', 'False', 'FALSE']);

class Decoder {
  readonly problems: string[] = [];

  private fail(value: unknown, target: string): undefined {
    const tag = yamlTag(value);
    const shown = typeof value === 'object' && value !== null ? '' : ` \`${String(value)}\``;
    this.problems.push(`cannot unmarshal ${tag}${shown} into ${target}`);
    return undefined;
  }

  str(value: unknown): string | undefined {
    if (value === null || value === undefined) {
      return undefined;
    }
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }
    return this.fail(value, 'string');
  }

  bool(value: unknown): boolean | undefined {
    if (value === null || value === undefined) {
      return undefined;
    }
    if (typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'string') {
      if (YAML11_TRUE.has(value)) {
        return true;
      }
      if (YAML11_FALSE.has(value)) {
        return false;
      }
    }
    return this.fail(value, 'bool');
  }

  int(value: unknown): number | undefined {
    if (value === null || value === undefined) {
      return undefined;
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      return value;
    }
    return this.fail(value, 'int');
  }

  strList(value: unknown): string[] | undefined {
    if (value === null || value === undefined) {
      return undefined;
    }
    if (!Array.isArray(value)) {
      return this.fail(value, '[]string');
    }
    const result: string[] = [];
    for (const item of value) {
      const decoded = this.str(item);
      result.push(decoded ?? '');
    }
    return result;
  }

  map(value: unknown, target: string): Raw | undefined {
    if (value === null || value === undefined) {
      return undefined;
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
      return this.fail(value, target);
    }
    return value as Raw;
  }

  list(value: unknown, target: string): unknown[] | undefined {
    if (value === null || value === undefined) {
      return undefined;
    }
    if (!Array.isArray(value)) {
      return this.fail(value, target);
    }
    return value;
  }
}

/** Assigns only the defined entries, so Go zero values set by the constructors are kept. */
function defined<T extends object>(values: { [K in keyof T]?: T[K] | undefined }): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) {
      (result as Record<string, unknown>)[key] = value;
    }
  }
  return result;
}

function decodeSetup(d: Decoder, raw: Raw): SetupConfig {
  const depsRaw = d.map(raw.deps, 'config.DepsConfig');
  const stepsRaw = d.list(raw.steps, '[]config.SetupStep');
  return new SetupConfig(
    defined<SetupConfig>({
      packages: d.strList(raw.packages),
      run: d.strList(raw.run),
      deps: depsRaw
        ? new DepsConfig(
            defined<DepsConfig>({ command: d.str(depsRaw.command), triggers: d.strList(depsRaw.triggers) }),
          )
        : undefined,
      steps: stepsRaw?.map((item) => {
        const step = d.map(item, 'config.SetupStep') ?? {};
        return new SetupStep(
          defined<SetupStep>({
            name: d.str(step.name),
            run: d.str(step.run),
            dependsOn: d.strList(step.depends_on),
            invalidateOn: d.strList(step.invalidate_on),
            cache: d.bool(step.cache),
          }),
        );
      }),
    }),
  );
}

function decodeService(d: Decoder, value: unknown): ServiceConfig | undefined {
  const raw = d.map(value, 'config.ServiceConfig');
  if (!raw) {
    return undefined;
  }
  return defined<ServiceConfig>({ name: d.str(raw.name), command: d.str(raw.command), port: d.int(raw.port) });
}

function decodeDev(d: Decoder, raw: Raw): DevConfig {
  return defined<DevConfig>({ lsp: decodeService(d, raw.lsp), dap: decodeService(d, raw.dap) });
}

function decodeScripts(d: Decoder, value: unknown): Record<string, Script> | undefined {
  const raw = d.map(value, 'map[string]config.Script');
  if (!raw) {
    return undefined;
  }
  const scripts: Record<string, Script> = {};
  for (const [name, entry] of Object.entries(raw)) {
    const script = d.map(entry, 'config.Script') ?? {};
    scripts[name] = new Script(
      defined<Script>({
        command: d.str(script.command),
        description: d.str(script.description),
        ports: d.strList(script.ports),
        env: d.strList(script.env),
        composite: d.strList(script.composite),
        workdir: d.str(script.workdir),
      }),
    );
  }
  return scripts;
}

function decodeMounts(d: Decoder, value: unknown): MountConfig[] | undefined {
  const list = d.list(value, '[]config.MountConfig');
  return list?.map((item) => {
    const mount = d.map(item, 'config.MountConfig') ?? {};
    const result: MountConfig = { source: d.str(mount.source) ?? '', target: d.str(mount.target) ?? '' };
    const readOnly = d.bool(mount.readonly);
    if (readOnly !== undefined) {
      result.readOnly = readOnly;
    }
    return result;
  });
}

/** Decodes an already-parsed YAML value into a `Config`. */
export function decodeConfigValue(value: unknown): Config {
  const d = new Decoder();
  if (value === null || value === undefined) {
    return new Config();
  }
  const raw = d.map(value, 'config.Config');
  if (!raw) {
    throw new YamlDecodeError(d.problems);
  }

  const setupRaw = d.map(raw.setup, 'config.SetupConfig');
  const networkRaw = d.map(raw.network, 'config.NetworkConfig');
  const resourcesRaw = d.map(raw.resources, 'config.ResourceConfig');
  const processRaw = d.map(raw.process, 'config.ProcessConfig');
  const isolationRaw = d.map(raw.isolation, 'config.IsolationConfig');
  const sandboxRaw = d.map(raw.sandbox, 'config.SandboxConfig');
  const devRaw = d.map(raw.dev, 'config.DevConfig');

  const cfg = new Config(
    defined<Config>({
      image: d.str(raw.image),
      workdir: d.str(raw.workdir),
      dockerfile: d.str(raw.dockerfile),
      dockerfileInline: d.str(raw.dockerfile_inline),
      setup: setupRaw ? decodeSetup(d, setupRaw) : undefined,
      mounts: decodeMounts(d, raw.mounts),
      network: networkRaw
        ? new NetworkConfig(
            defined<NetworkConfig>({
              mode: d.str(networkRaw.mode),
              join: d.strList(networkRaw.join),
              aliases: d.strList(networkRaw.aliases),
            }),
          )
        : undefined,
      ports: d.strList(raw.ports),
      env: d.strList(raw.env),
      resources: resourcesRaw
        ? defined({
            memory: d.str(resourcesRaw.memory),
            cpus: d.str(resourcesRaw.cpus),
            pids: d.int(resourcesRaw.pids),
          })
        : undefined,
      process: processRaw
        ? defined({
            init: d.bool(processRaw.init),
            killOnExit: d.bool(processRaw.kill_on_exit),
            gracePeriod: d.str(processRaw.grace_period),
            cleanupOrphans: d.bool(processRaw.cleanup_orphans),
            orphanTimeout: d.str(processRaw.orphan_timeout),
          })
        : undefined,
      isolation: isolationRaw
        ? defined({ mode: d.str(isolationRaw.mode), sharedCache: d.bool(isolationRaw.shared_cache) })
        : undefined,
      idleTimeout: d.str(raw.idle_timeout),
      scripts: decodeScripts(d, raw.scripts),
      sandbox: sandboxRaw
        ? defined({
            enabled: d.bool(sandboxRaw.enabled),
            network: d.bool(sandboxRaw.network),
            readOnlyRoot: d.bool(sandboxRaw.readonly_root),
            mountMode: d.str(sandboxRaw.mount_mode),
            seccompProfile: d.str(sandboxRaw.seccomp_profile),
            timeout: d.str(sandboxRaw.timeout),
          })
        : undefined,
      watchFiles: d.strList(raw.watch_files),
      dev: devRaw ? decodeDev(d, devRaw) : undefined,
    }),
  );

  if (d.problems.length > 0) {
    throw new YamlDecodeError(d.problems);
  }
  return cfg;
}

/** Parses YAML text and decodes it into a `Config`. Throws on syntax and type errors. */
export function decodeConfig(text: string): Config {
  let value: unknown;
  try {
    value = parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`yaml: ${message}`, { cause: err });
  }
  return decodeConfigValue(value);
}
