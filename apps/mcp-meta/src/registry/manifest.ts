import { createHash } from 'node:crypto';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { formatGoDuration, goMarshal, parseGoDuration, sortKeysDeep } from '@/common/go-json';

/** Durations are kept in milliseconds; 0 means "not set". */
export const DefaultStartupTimeout = 10_000;
export const DefaultCallTimeout = 30_000;
export const DefaultShutdownTimeout = 5_000;

export interface Author {
  name: string;
  email?: string;
  url?: string;
}

export interface Metadata {
  name: string;
  description: string;
  labels?: Record<string, string>;
  namespace?: string;
  version?: string;
  displayName?: string;
  license?: string;
  homepage?: string;
  repository?: string;
  keywords?: string[];
  authors?: Author[];
}

export interface PriceAmount {
  amount: string;
  currency: string;
}

export interface TierLimits {
  calls?: number;
  features?: string[];
}

export interface PricingTier {
  name: string;
  price?: PriceAmount;
  period?: string;
  limits?: TierLimits;
}

export interface PricingSpec {
  model: string;
  price?: PriceAmount;
  freeQuota?: number;
  tiers?: PricingTier[];
}

export interface SupportSpec {
  email?: string;
  documentation?: string;
  issues?: string;
}

export interface MarketplaceSpec {
  pricing?: PricingSpec;
  visibility?: string;
  categories?: string[];
  support?: SupportSpec;
  verified?: boolean;
}

export interface HealthCheck {
  enabled: boolean;
  interval: number;
}

export interface LatencyScalingSpec {
  targetP50?: number;
  targetP95?: number;
  targetP99?: number;
  windowSize?: number;
  scaleUpThreshold?: number;
  scaleDownThreshold?: number;
}

export interface WarmPoolSpec {
  scaleToZero: boolean;
  idleTimeout: number;
  minWarmPods: number;
  coldStartTarget: number;
  predictiveScaling: boolean;
  warmupLeadTime: number;
}

export interface ScalingSpec {
  minReplicas: number;
  maxReplicas: number;
  targetPending: number;
  scaleDownDelay: number;
  latency?: LatencyScalingSpec;
  warmPool?: WarmPoolSpec;
}

export interface ToolContract {
  id: string;
  version: string;
  /** Computed from inputSchema; never read from YAML. */
  schema_hash?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  timeout: number;
  /** JSON Schema with keys sorted (Go marshals the decoded YAML map), or undefined when absent. */
  inputSchema?: unknown;
  contract?: ToolContract;
  maxRetries?: number;
  retryBaseDelay?: number;
  maxResponseSize?: number;
}

export interface BuildSpec {
  runtime?: string;
  dockerfile?: string;
  context?: string;
}

export interface ResourceSpec {
  cpu?: string;
  memory?: string;
  ephemeralStorage?: string;
  timeout?: number;
}

export interface CircuitBreakerSpec {
  failureThreshold: number;
  resetTimeout: number;
  successThreshold: number;
}

export interface RetrySpec {
  maxRetries: number;
  baseDelay: number;
  maxDelay: number;
}

export interface ProviderSpec {
  organization: string;
  url?: string;
}

export interface A2ACapabilities {
  streaming: boolean;
  pushNotifications: boolean;
}

export interface AuthScheme {
  scheme: string;
  bearerFormat?: string;
}

export interface A2AAuthSpec {
  schemes: AuthScheme[];
}

export interface AgentCardSpec {
  name: string;
  description: string;
  url?: string;
  version?: string;
  provider?: ProviderSpec;
  capabilities?: A2ACapabilities;
  authentication?: A2AAuthSpec;
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
}

export interface SkillDef {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  examples?: string[];
  mapToTools: string[];
}

export interface PodSpec {
  /** Set from metadata.name. */
  name: string;
  runtime: string;
  command: string[];
  workdir: string;
  env: Record<string, string>;
  startupTimeout: number;
  callTimeout: number;
  shutdownTimeout: number;
  healthCheck?: HealthCheck;
  preWarm: boolean;
  scaling?: ScalingSpec;
  tools: ToolDef[];
  language?: string;
  build?: BuildSpec;
  resources?: ResourceSpec;
  image?: string;
  runtimeBackend?: string;
  circuitBreaker?: CircuitBreakerSpec;
  retry?: RetrySpec;
  maxResponseSize?: number;
  agentCard?: AgentCardSpec;
  skills?: SkillDef[];
}

export interface Manifest {
  apiVersion: string;
  kind: string;
  metadata: Metadata;
  spec: PodSpec;
  marketplace?: MarketplaceSpec;
}

/** Mirrors ComputeSchemaHash: "sha256:" + hex(sha256(canonical JSON)), "" for an empty schema. */
export function computeSchemaHash(schema: unknown): string {
  if (schema === undefined) return '';
  let normalized = schema;
  if (typeof schema === 'string') {
    if (schema.length === 0) return '';
    try {
      normalized = JSON.parse(schema);
    } catch {
      return '';
    }
  }
  const canonical = goMarshal(sortKeysDeep(normalized));
  return 'sha256:' + createHash('sha256').update(canonical).digest('hex');
}

// ---------------------------------------------------------------------------
// YAML decoding (mirrors yaml.v3 into the Go structs: unknown keys ignored, scalars coerced, wrong shapes rejected)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

class DecodeError extends Error {}

function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown, path: string): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw new DecodeError(`cannot unmarshal ${kind(v)} into ${path} of type string`);
}

function optStr(v: unknown, path: string): string | undefined {
  const s = str(v, path);
  return s === '' ? undefined : s;
}

function int(v: unknown, path: string): number {
  if (v === undefined || v === null) return 0;
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^[-+]?\d+$/.test(v.trim())) return Number(v.trim());
  throw new DecodeError(`cannot unmarshal ${kind(v)} \`${String(v)}\` into ${path} of type int`);
}

function bool(v: unknown, path: string): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const t = v.toLowerCase();
    if (['true', 'yes', 'on', 'y'].includes(t)) return true;
    if (['false', 'no', 'off', 'n'].includes(t)) return false;
  }
  throw new DecodeError(`cannot unmarshal ${kind(v)} \`${String(v)}\` into ${path} of type bool`);
}

function duration(v: unknown, path: string): number {
  const s = str(v, path);
  if (s === '') return 0;
  try {
    return parseGoDuration(s);
  } catch (err) {
    throw new DecodeError(`invalid duration "${s}": ${(err as Error).message}`);
  }
}

function strList(v: unknown, path: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new DecodeError(`cannot unmarshal ${kind(v)} into ${path} of type []string`);
  return v.map((x, i) => str(x, `${path}[${i}]`));
}

function strMap(v: unknown, path: string): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObj(v)) throw new DecodeError(`cannot unmarshal ${kind(v)} into ${path} of type map[string]string`);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) out[k] = str(val, `${path}.${k}`);
  return out;
}

function obj(v: unknown, path: string): Obj | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObj(v)) throw new DecodeError(`cannot unmarshal ${kind(v)} into ${path}`);
  return v;
}

function list(v: unknown, path: string): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new DecodeError(`cannot unmarshal ${kind(v)} into ${path}`);
  return v;
}

function kind(v: unknown): string {
  if (Array.isArray(v)) return '!!seq';
  if (isObj(v)) return '!!map';
  if (typeof v === 'number') return Number.isInteger(v) ? '!!int' : '!!float';
  if (typeof v === 'boolean') return '!!bool';
  if (typeof v === 'string') return '!!str';
  return '!!null';
}

function prune<T extends object>(o: T): T {
  for (const key of Object.keys(o) as (keyof T)[]) {
    if (o[key] === undefined) delete o[key];
  }
  return o;
}

function decodePrice(v: unknown, path: string): PriceAmount | undefined {
  const o = obj(v, path);
  if (!o) return undefined;
  return { amount: str(o.amount, `${path}.amount`), currency: str(o.currency, `${path}.currency`) };
}

function decodeMarketplace(v: unknown): MarketplaceSpec | undefined {
  const o = obj(v, 'marketplace');
  if (!o) return undefined;
  const p = obj(o.pricing, 'marketplace.pricing');
  const s = obj(o.support, 'marketplace.support');
  return prune({
    pricing: p
      ? prune({
          model: str(p.model, 'pricing.model'),
          price: decodePrice(p.price, 'pricing.price'),
          freeQuota: int(p.freeQuota, 'pricing.freeQuota') || undefined,
          tiers: p.tiers
            ? list(p.tiers, 'pricing.tiers').map((t, i) => {
                const to = obj(t, `pricing.tiers[${i}]`) ?? {};
                const lim = obj(to.limits, 'limits');
                return prune({
                  name: str(to.name, 'tier.name'),
                  price: decodePrice(to.price, 'tier.price'),
                  period: optStr(to.period, 'tier.period'),
                  limits: lim
                    ? prune({ calls: int(lim.calls, 'limits.calls') || undefined, features: strList(lim.features, 'limits.features') })
                    : undefined,
                });
              })
            : undefined,
        })
      : undefined,
    visibility: optStr(o.visibility, 'marketplace.visibility'),
    categories: strList(o.categories, 'marketplace.categories'),
    support: s
      ? prune({
          email: optStr(s.email, 'support.email'),
          documentation: optStr(s.documentation, 'support.documentation'),
          issues: optStr(s.issues, 'support.issues'),
        })
      : undefined,
    verified: bool(o.verified, 'marketplace.verified') || undefined,
  });
}

function decodeTool(v: unknown, i: number): ToolDef {
  const o = obj(v, `spec.tools[${i}]`) ?? {};
  const c = obj(o.contract, 'contract');
  const tool: ToolDef = prune({
    name: str(o.name, 'tool.name'),
    description: str(o.description, 'tool.description'),
    timeout: duration(o.timeout, 'tool.timeout'),
    inputSchema: undefined as unknown,
    contract: c ? { id: str(c.id, 'contract.id'), version: str(c.version, 'contract.version') } : undefined,
    maxRetries: int(o.maxRetries, 'tool.maxRetries') || undefined,
    retryBaseDelay: duration(o.retryBaseDelay, 'tool.retryBaseDelay') || undefined,
    maxResponseSize: int(o.maxResponseSize, 'tool.maxResponseSize') || undefined,
  });
  if (tool.timeout === undefined) tool.timeout = 0;
  if ('inputSchema' in o) {
    // yaml.v3 decodes into any, json.Marshal sorts the map keys.
    tool.inputSchema = sortKeysDeep(o.inputSchema ?? null);
  }
  if (tool.contract && tool.inputSchema !== undefined) {
    tool.contract.schema_hash = computeSchemaHash(tool.inputSchema);
  }
  return tool;
}

function decodeSpec(v: unknown, name: string): PodSpec {
  const o = obj(v, 'spec') ?? {};
  const hc = obj(o.healthCheck, 'spec.healthCheck');
  const sc = obj(o.scaling, 'spec.scaling');
  const cb = obj(o.circuitBreaker, 'spec.circuitBreaker');
  const rt = obj(o.retry, 'spec.retry');
  const ac = obj(o.agentCard, 'spec.agentCard');
  const b = obj(o.build, 'spec.build');
  const r = obj(o.resources, 'spec.resources');
  const spec: PodSpec = {
    name,
    runtime: str(o.runtime, 'spec.runtime'),
    command: strList(o.command, 'spec.command') ?? [],
    workdir: str(o.workdir, 'spec.workdir'),
    env: strMap(o.env, 'spec.env') ?? {},
    startupTimeout: duration(o.startupTimeout, 'spec.startupTimeout'),
    callTimeout: duration(o.callTimeout, 'spec.callTimeout'),
    shutdownTimeout: duration(o.shutdownTimeout, 'spec.shutdownTimeout'),
    preWarm: bool(o.preWarm, 'spec.preWarm'),
    tools: list(o.tools, 'spec.tools').map(decodeTool),
  };
  if (hc) spec.healthCheck = { enabled: bool(hc.enabled, 'healthCheck.enabled'), interval: duration(hc.interval, 'healthCheck.interval') };
  if (sc) {
    const lat = obj(sc.latency, 'scaling.latency');
    const wp = obj(sc.warmPool, 'scaling.warmPool');
    spec.scaling = prune({
      minReplicas: int(sc.minReplicas, 'scaling.minReplicas'),
      maxReplicas: int(sc.maxReplicas, 'scaling.maxReplicas'),
      targetPending: int(sc.targetPending, 'scaling.targetPending'),
      scaleDownDelay: duration(sc.scaleDownDelay, 'scaling.scaleDownDelay'),
      latency: lat
        ? prune({
            targetP50: int(lat.targetP50, 'latency.targetP50') || undefined,
            targetP95: int(lat.targetP95, 'latency.targetP95') || undefined,
            targetP99: int(lat.targetP99, 'latency.targetP99') || undefined,
            windowSize: int(lat.windowSize, 'latency.windowSize') || undefined,
            scaleUpThreshold: int(lat.scaleUpThreshold, 'latency.scaleUpThreshold') || undefined,
            scaleDownThreshold: int(lat.scaleDownThreshold, 'latency.scaleDownThreshold') || undefined,
          })
        : undefined,
      warmPool: wp
        ? {
            scaleToZero: bool(wp.scaleToZero, 'warmPool.scaleToZero'),
            idleTimeout: duration(wp.idleTimeout, 'warmPool.idleTimeout'),
            minWarmPods: int(wp.minWarmPods, 'warmPool.minWarmPods'),
            coldStartTarget: duration(wp.coldStartTarget, 'warmPool.coldStartTarget'),
            predictiveScaling: bool(wp.predictiveScaling, 'warmPool.predictiveScaling'),
            warmupLeadTime: duration(wp.warmupLeadTime, 'warmPool.warmupLeadTime'),
          }
        : undefined,
    });
  }
  const language = optStr(o.language, 'spec.language');
  if (language !== undefined) spec.language = language;
  if (b) spec.build = prune({ runtime: optStr(b.runtime, 'build.runtime'), dockerfile: optStr(b.dockerfile, 'build.dockerfile'), context: optStr(b.context, 'build.context') });
  if (r) {
    spec.resources = prune({
      cpu: optStr(r.cpu, 'resources.cpu'),
      memory: optStr(r.memory, 'resources.memory'),
      ephemeralStorage: optStr(r.ephemeralStorage, 'resources.ephemeralStorage'),
      timeout: duration(r.timeout, 'resources.timeout') || undefined,
    });
  }
  const image = optStr(o.image, 'spec.image');
  if (image !== undefined) spec.image = image;
  const backend = optStr(o.runtimeBackend, 'spec.runtimeBackend');
  if (backend !== undefined) spec.runtimeBackend = backend;
  if (cb) {
    spec.circuitBreaker = {
      failureThreshold: int(cb.failureThreshold, 'circuitBreaker.failureThreshold'),
      resetTimeout: duration(cb.resetTimeout, 'circuitBreaker.resetTimeout'),
      successThreshold: int(cb.successThreshold, 'circuitBreaker.successThreshold'),
    };
  }
  if (rt) {
    spec.retry = {
      maxRetries: int(rt.maxRetries, 'retry.maxRetries'),
      baseDelay: duration(rt.baseDelay, 'retry.baseDelay'),
      maxDelay: duration(rt.maxDelay, 'retry.maxDelay'),
    };
  }
  const mrs = int(o.maxResponseSize, 'spec.maxResponseSize');
  if (mrs) spec.maxResponseSize = mrs;
  if (ac) {
    const prov = obj(ac.provider, 'agentCard.provider');
    const caps = obj(ac.capabilities, 'agentCard.capabilities');
    const auth = obj(ac.authentication, 'agentCard.authentication');
    spec.agentCard = prune({
      name: str(ac.name, 'agentCard.name'),
      description: str(ac.description, 'agentCard.description'),
      url: optStr(ac.url, 'agentCard.url'),
      version: optStr(ac.version, 'agentCard.version'),
      provider: prov ? prune({ organization: str(prov.organization, 'provider.organization'), url: optStr(prov.url, 'provider.url') }) : undefined,
      capabilities: caps
        ? { streaming: bool(caps.streaming, 'capabilities.streaming'), pushNotifications: bool(caps.pushNotifications, 'capabilities.pushNotifications') }
        : undefined,
      authentication: auth
        ? {
            schemes: list(auth.schemes, 'authentication.schemes').map((s, i) => {
              const so = obj(s, `schemes[${i}]`) ?? {};
              return prune({ scheme: str(so.scheme, 'scheme'), bearerFormat: optStr(so.bearerFormat, 'bearerFormat') });
            }),
          }
        : undefined,
      defaultInputModes: strList(ac.defaultInputModes, 'agentCard.defaultInputModes'),
      defaultOutputModes: strList(ac.defaultOutputModes, 'agentCard.defaultOutputModes'),
    });
  }
  if (o.skills !== undefined && o.skills !== null) {
    spec.skills = list(o.skills, 'spec.skills').map((s, i) => {
      const so = obj(s, `spec.skills[${i}]`) ?? {};
      return prune({
        id: str(so.id, 'skill.id'),
        name: str(so.name, 'skill.name'),
        description: str(so.description, 'skill.description'),
        tags: strList(so.tags, 'skill.tags'),
        examples: strList(so.examples, 'skill.examples'),
        mapToTools: strList(so.mapToTools, 'skill.mapToTools') ?? [],
      });
    });
  }
  return spec;
}

function decodeMetadata(v: unknown): Metadata {
  const o = obj(v, 'metadata') ?? {};
  return prune({
    name: str(o.name, 'metadata.name'),
    description: str(o.description, 'metadata.description'),
    labels: strMap(o.labels, 'metadata.labels'),
    namespace: optStr(o.namespace, 'metadata.namespace'),
    version: optStr(o.version, 'metadata.version'),
    displayName: optStr(o.displayName, 'metadata.displayName'),
    license: optStr(o.license, 'metadata.license'),
    homepage: optStr(o.homepage, 'metadata.homepage'),
    repository: optStr(o.repository, 'metadata.repository'),
    keywords: strList(o.keywords, 'metadata.keywords'),
    authors: o.authors
      ? list(o.authors, 'metadata.authors').map((a, i) => {
          const ao = obj(a, `authors[${i}]`) ?? {};
          return prune({ name: str(ao.name, 'author.name'), email: optStr(ao.email, 'author.email'), url: optStr(ao.url, 'author.url') });
        })
      : undefined,
  });
}

/** Mirrors ParseManifest: YAML → Manifest, spec.name from metadata.name, defaults applied. */
export function parseManifest(data: string | Buffer): Manifest {
  let doc: unknown;
  try {
    doc = parseYaml(data.toString(), { uniqueKeys: false });
  } catch (err) {
    throw new Error(`parse manifest: yaml: ${(err as Error).message}`, { cause: err });
  }
  try {
    if (doc !== null && doc !== undefined && !isObj(doc)) {
      throw new DecodeError(`cannot unmarshal ${kind(doc)} into registry.Manifest`);
    }
    const o = (doc ?? {}) as Obj;
    const metadata = decodeMetadata(o.metadata);
    const manifest: Manifest = {
      apiVersion: str(o.apiVersion, 'apiVersion'),
      kind: str(o.kind, 'kind'),
      metadata,
      spec: decodeSpec(o.spec, metadata.name),
    };
    const mp = decodeMarketplace(o.marketplace);
    if (mp) manifest.marketplace = mp;
    applyDefaults(manifest);
    return manifest;
  } catch (err) {
    throw new Error(`parse manifest: yaml: unmarshal errors:\n  ${(err as Error).message}`, { cause: err });
  }
}

function applyDefaults(m: Manifest): void {
  if (m.spec.startupTimeout === 0) m.spec.startupTimeout = DefaultStartupTimeout;
  if (m.spec.callTimeout === 0) m.spec.callTimeout = DefaultCallTimeout;
  if (m.spec.shutdownTimeout === 0) m.spec.shutdownTimeout = DefaultShutdownTimeout;
}

/** Re-serializes a manifest to YAML (durations in Go format). Used by the deploy pipeline. */
export function manifestToYaml(m: Manifest): string {
  const durKeys = new Set([
    'startupTimeout',
    'callTimeout',
    'shutdownTimeout',
    'interval',
    'scaleDownDelay',
    'idleTimeout',
    'coldStartTarget',
    'warmupLeadTime',
    'timeout',
    'retryBaseDelay',
    'resetTimeout',
    'baseDelay',
    'maxDelay',
  ]);
  const convert = (v: unknown, key?: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => convert(x));
    if (isObj(v)) {
      const out: Obj = {};
      for (const [k, val] of Object.entries(v)) {
        if (k === 'schema_hash' || (k === 'name' && key === 'spec')) continue;
        out[k] = convert(val, k);
      }
      return out;
    }
    if (typeof v === 'number' && key && durKeys.has(key)) return formatGoDuration(v);
    return v;
  };
  return stringifyYaml(convert(m));
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Mirrors ValidateManifest. Returns every error message. */
export function validateManifest(m: Manifest): string[] {
  const errs: string[] = [];
  if (m.apiVersion !== 'mcp-meta/v1') errs.push(`invalid apiVersion: ${goQuote(m.apiVersion)} (expected mcp-meta/v1)`);
  if (m.kind !== 'ToolPod' && m.kind !== 'AgentPod') errs.push(`invalid kind: ${goQuote(m.kind)} (expected ToolPod or AgentPod)`);
  if (m.metadata.name === '') errs.push('metadata.name is required');
  if (m.spec.command.length === 0 && !m.spec.image && !m.spec.runtimeBackend) {
    errs.push('spec.command, spec.image, or spec.runtimeBackend is required');
  }
  if (m.spec.language) {
    if (!['python', 'go', 'node', 'rust', 'custom'].includes(m.spec.language)) {
      errs.push(`invalid language: ${goQuote(m.spec.language)} (expected python, go, node, rust, or custom)`);
    }
  }
  const toolNames = new Set<string>();
  for (const tool of m.spec.tools) {
    if (tool.name === '') errs.push('tool name is required');
    if (toolNames.has(tool.name)) errs.push(`duplicate tool name within pod: ${tool.name}`);
    toolNames.add(tool.name);
  }
  errs.push(...validateMarketplace(m));
  if (m.kind === 'AgentPod') {
    if (!m.spec.agentCard) {
      errs.push('agentCard is required for AgentPod');
    } else {
      if (m.spec.agentCard.name === '') errs.push('agentCard.name is required');
      if (m.spec.agentCard.description === '') errs.push('agentCard.description is required');
    }
    if (!m.spec.skills || m.spec.skills.length === 0) errs.push('at least one skill is required for AgentPod');
    for (const skill of m.spec.skills ?? []) {
      if (skill.id === '') errs.push('skill id is required');
      if (skill.name === '') errs.push('skill name is required');
    }
  }
  return errs;
}

/** Mirrors ValidateForPublish. */
export function validateForPublish(m: Manifest): string[] {
  const errs = validateManifest(m);
  if (!m.metadata.namespace) errs.push('metadata.namespace is required for publishing');
  if (!m.metadata.version) errs.push('metadata.version is required for publishing');
  if (!m.metadata.description) errs.push('metadata.description is required for publishing');
  if (!m.marketplace || !m.marketplace.pricing) errs.push('marketplace.pricing is required for publishing');
  return errs;
}

function validateMarketplace(m: Manifest): string[] {
  const errs: string[] = [];
  if (m.metadata.version) {
    if (!isValidSemver(m.metadata.version)) errs.push(`metadata.version must be valid semver: ${goQuote(m.metadata.version)}`);
  }
  if (m.marketplace?.visibility) {
    if (!['public', 'private', 'unlisted'].includes(m.marketplace.visibility)) {
      errs.push('marketplace.visibility must be one of: public, private, unlisted');
    }
  }
  const p = m.marketplace?.pricing;
  if (p) {
    if (!['free', 'per-call', 'subscription'].includes(p.model)) {
      errs.push('marketplace.pricing.model must be one of: free, per-call, subscription');
    }
    if (p.model === 'per-call' && !p.price) errs.push('marketplace.pricing.price is required for per-call model');
    if (p.model === 'subscription' && (!p.tiers || p.tiers.length === 0)) {
      errs.push('marketplace.pricing.tiers is required for subscription model');
    }
  }
  return errs;
}

/** Simplified semver check, exactly as the Go server: starts with a digit and has at least one dot. */
export function isValidSemver(version: string): boolean {
  if (version === '') return false;
  if (version[0] < '0' || version[0] > '9') return false;
  return version.includes('.');
}

export function manifestSlug(m: Manifest): string {
  return m.metadata.namespace ? `${m.metadata.namespace}/${m.metadata.name}` : m.metadata.name;
}

export function manifestVersionedSlug(m: Manifest): string {
  const slug = manifestSlug(m);
  return m.metadata.version ? `${slug}@${m.metadata.version}` : slug;
}

/** Go's %q for plain strings. */
export function goQuote(s: string): string {
  return JSON.stringify(s);
}
