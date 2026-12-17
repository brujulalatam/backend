import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse } from 'yaml';
import { errorMessage, wrapError } from '@/common/errors';

/** One service of a compose file. `*Raw` fields keep the original YAML value. */
export class ComposeService {
  image = '';
  build: unknown = undefined;
  containerName = '';
  ports: unknown[] = [];
  environment: string[] | undefined = undefined;
  environmentRaw: unknown = undefined;
  volumes: string[] = [];
  networks: string[] | undefined = undefined;
  networksRaw: unknown = undefined;
  dependsOn: string[] | undefined = undefined;
  dependsOnRaw: unknown = undefined;
  command: unknown = undefined;
  entrypoint: unknown = undefined;
  workingDir = '';
  user = '';
  restart = '';
  labels: unknown = undefined;
}

export interface ComposeNetwork {
  driver: string;
  external: boolean;
  internal: boolean;
  labels: Record<string, string>;
}

export interface ComposeVolume {
  driver: string;
  external: boolean;
  labels: Record<string, string>;
}

/** A parsed `docker-compose.yml` / `compose.yaml`. */
export class ComposeFile {
  version = '';
  services: Record<string, ComposeService> = {};
  networks: Record<string, ComposeNetwork> = {};
  volumes: Record<string, ComposeVolume> = {};
  /** Not read from YAML: the file the compose definition came from. */
  path = '';

  serviceNames(): string[] {
    return Object.keys(this.services);
  }

  networkNames(): string[] {
    return Object.keys(this.networks);
  }

  volumeNames(): string[] {
    return Object.keys(this.volumes);
  }

  /** The service's networks, `["default"]` when it lists none, `undefined` for an unknown service. */
  getServiceNetworks(serviceName: string): string[] | undefined {
    const service = Object.prototype.hasOwnProperty.call(this.services, serviceName)
      ? this.services[serviceName]
      : undefined;
    if (!service) {
      return undefined;
    }
    if (service.networks && service.networks.length > 0) {
      return service.networks;
    }
    return ['default'];
  }
}

const COMPOSE_FILE_NAMES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

type Raw = Record<string, unknown>;

/** Collects yaml.v3-style type errors while decoding. */
class Decoder {
  readonly problems: string[] = [];

  private fail(value: unknown, target: string): undefined {
    const tag = Array.isArray(value)
      ? '!!seq'
      : typeof value === 'object' && value !== null
        ? '!!map'
        : typeof value === 'boolean'
          ? '!!bool'
          : typeof value === 'number'
            ? Number.isInteger(value)
              ? '!!int'
              : '!!float'
            : '!!str';
    const shown = typeof value === 'object' && value !== null ? '' : ` \`${String(value)}\``;
    this.problems.push(`cannot unmarshal ${tag}${shown} into ${target}`);
    return undefined;
  }

  str(value: unknown): string {
    if (value === null || value === undefined) {
      return '';
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }
    this.fail(value, 'string');
    return '';
  }

  bool(value: unknown): boolean {
    if (value === null || value === undefined) {
      return false;
    }
    if (typeof value === 'boolean') {
      return value;
    }
    this.fail(value, 'bool');
    return false;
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

  strList(value: unknown): string[] {
    return (this.list(value, '[]string') ?? []).map((item) => this.str(item));
  }

  strMap(value: unknown): Record<string, string> {
    const raw = this.map(value, 'map[string]string') ?? {};
    const result: Record<string, string> = {};
    for (const [key, item] of Object.entries(raw)) {
      result[key] = this.str(item);
    }
    return result;
  }
}

function decodeService(d: Decoder, value: unknown): ComposeService {
  const service = new ComposeService();
  const raw = d.map(value, 'discovery.ComposeService');
  if (!raw) {
    return service;
  }
  service.image = d.str(raw.image);
  service.build = raw.build ?? undefined;
  service.containerName = d.str(raw.container_name);
  service.ports = d.list(raw.ports, '[]interface {}') ?? [];
  service.environmentRaw = raw.environment ?? undefined;
  service.volumes = d.strList(raw.volumes);
  service.networksRaw = raw.networks ?? undefined;
  service.dependsOnRaw = raw.depends_on ?? undefined;
  service.command = raw.command ?? undefined;
  service.entrypoint = raw.entrypoint ?? undefined;
  service.workingDir = d.str(raw.working_dir);
  service.user = d.str(raw.user);
  service.restart = d.str(raw.restart);
  service.labels = raw.labels ?? undefined;
  return service;
}

function decodeNetwork(d: Decoder, value: unknown): ComposeNetwork {
  const raw = d.map(value, 'discovery.ComposeNetwork') ?? {};
  return {
    driver: d.str(raw.driver),
    external: d.bool(raw.external),
    internal: d.bool(raw.internal),
    labels: d.strMap(raw.labels),
  };
}

function decodeVolume(d: Decoder, value: unknown): ComposeVolume {
  const raw = d.map(value, 'discovery.ComposeVolume') ?? {};
  return { driver: d.str(raw.driver), external: d.bool(raw.external), labels: d.strMap(raw.labels) };
}

/** Decodes parsed YAML into a `ComposeFile` (yaml.v3 semantics: unknown keys ignored). */
export function decodeComposeFile(value: unknown): ComposeFile {
  const d = new Decoder();
  const compose = new ComposeFile();
  const raw = d.map(value, 'discovery.ComposeFile');
  if (raw) {
    compose.version = d.str(raw.version);
    for (const [name, item] of Object.entries(d.map(raw.services, 'map[string]discovery.ComposeService') ?? {})) {
      compose.services[name] = decodeService(d, item);
    }
    for (const [name, item] of Object.entries(d.map(raw.networks, 'map[string]discovery.ComposeNetwork') ?? {})) {
      compose.networks[name] = decodeNetwork(d, item);
    }
    for (const [name, item] of Object.entries(d.map(raw.volumes, 'map[string]discovery.ComposeVolume') ?? {})) {
      compose.volumes[name] = decodeVolume(d, item);
    }
  }
  if (d.problems.length > 0) {
    throw new Error(`yaml: unmarshal errors:\n  ${d.problems.join('\n  ')}`);
  }
  return compose;
}

/** Finds and parses compose files. */
export class ComposeDiscovery {
  /** The first compose file in `dir` (`docker-compose.yml` first), or `''`. */
  findComposeFile(dir: string): string {
    for (const name of COMPOSE_FILE_NAMES) {
      const path = join(dir, name);
      try {
        statSync(path);
        return path;
      } catch {
        continue;
      }
    }
    return '';
  }

  parse(path: string): ComposeFile {
    let data: string;
    try {
      data = readFileSync(path, 'utf8');
    } catch (err) {
      throw wrapError('failed to read compose file', err);
    }

    let compose: ComposeFile;
    try {
      let value: unknown;
      try {
        value = parse(data);
      } catch (err) {
        throw new Error(`yaml: ${errorMessage(err)}`, { cause: err });
      }
      compose = decodeComposeFile(value);
    } catch (err) {
      throw wrapError('failed to parse compose file', err);
    }

    compose.path = path;
    for (const service of Object.values(compose.services)) {
      service.environment = normalizeEnvironment(service.environmentRaw);
      service.networks = normalizeNetworks(service.networksRaw);
      service.dependsOn = normalizeDependsOn(service.dependsOnRaw);
    }
    return compose;
  }

  /** `COMPOSE_PROJECT_NAME`, or the directory's base name. */
  projectName(dir: string): string {
    const name = process.env.COMPOSE_PROJECT_NAME;
    if (name) {
      return name;
    }
    return basename(dir);
  }

  /** Compose's network naming: `<project>_<network>`. */
  networkName(project: string, network: string): string {
    return `${project}_${network}`;
  }

  /** Parses the compose file in `dir`; `undefined` when there is none. */
  discover(dir: string): ComposeFile | undefined {
    const path = this.findComposeFile(dir);
    if (path === '') {
      return undefined;
    }
    return this.parse(path);
  }
}

function isPlainMap(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Go's `%v` for scalar YAML values. */
function goValue(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    return Array.isArray(value)
      ? `[${value.map(goValue).join(' ')}]`
      : `map[${Object.entries(value)
          .map(([k, v]) => `${k}:${goValue(v)}`)
          .join(' ')}]`;
  }
  return String(value);
}

/** List or map form of `environment` → `KEY=value` strings (a null value gives just `KEY`). */
export function normalizeEnvironment(raw: unknown): string[] | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (isPlainMap(raw)) {
    return Object.entries(raw).map(([key, value]) =>
      value === null || value === undefined ? key : `${key}=${goValue(value)}`,
    );
  }
  return undefined;
}

/** List or map form of a service's `networks` → network names. */
export function normalizeNetworks(raw: unknown): string[] | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (isPlainMap(raw)) {
    return Object.keys(raw);
  }
  return undefined;
}

/** List or map form of `depends_on` → service names. */
export function normalizeDependsOn(raw: unknown): string[] | undefined {
  return normalizeNetworks(raw);
}
