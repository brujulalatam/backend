import { describe, expect, it } from 'vitest';
import { formatGoDuration } from '@/common/go-json';
import {
  DefaultCallTimeout,
  DefaultShutdownTimeout,
  DefaultStartupTimeout,
  computeSchemaHash,
  isValidSemver,
  manifestSlug,
  manifestToYaml,
  manifestVersionedSlug,
  parseManifest,
  validateForPublish,
  validateManifest,
  type Manifest,
  type MarketplaceSpec,
  type Metadata,
  type PodSpec,
} from '@/registry/manifest';

// Go: internal/registry/manifest_test.go.

/** A Manifest literal with Go zero values for everything not given. */
function mk(m: { apiVersion?: string; kind?: string; metadata?: Partial<Metadata>; spec?: Partial<PodSpec>; marketplace?: MarketplaceSpec }): Manifest {
  return {
    apiVersion: m.apiVersion ?? '',
    kind: m.kind ?? '',
    metadata: { name: '', description: '', ...m.metadata },
    spec: {
      name: m.metadata?.name ?? '',
      runtime: '',
      command: [],
      workdir: '',
      env: {},
      startupTimeout: 0,
      callTimeout: 0,
      shutdownTimeout: 0,
      preWarm: false,
      tools: [],
      ...m.spec,
    },
    ...(m.marketplace ? { marketplace: m.marketplace } : {}),
  };
}

const base = { apiVersion: 'mcp-meta/v1', kind: 'ToolPod' };
const tool = (name: string) => ({ name, description: '', timeout: 0 });

describe('ParseManifest', () => {
  it('minimal valid manifest', () => {
    const m = parseManifest(`
apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: test-pod
spec:
  command: ["python", "main.py"]
  tools:
    - name: hello
      description: Says hello
`);
    expect(m.apiVersion).toBe('mcp-meta/v1');
    expect(m.kind).toBe('ToolPod');
    expect(m.metadata.name).toBe('test-pod');
    expect(m.spec.name).toBe('test-pod');
    expect(m.spec.command).toEqual(['python', 'main.py']);
    expect(m.spec.tools).toHaveLength(1);
    expect(m.spec.tools[0].name).toBe('hello');
  });

  it('manifest with marketplace fields', () => {
    const m = parseManifest(`
apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: linter
  namespace: acme
  version: "1.0.0"
  description: Python linter tool
  license: MIT
  homepage: https://example.com
  keywords:
    - python
    - linting
  authors:
    - name: John Doe
      email: john@example.com
spec:
  command: ["python", "main.py"]
  tools:
    - name: lint
      description: Lint code
marketplace:
  visibility: public
  categories:
    - utilities
    - code-quality
  pricing:
    model: per-call
    price:
      amount: "0.001"
      currency: USD
    freeQuota: 100
`);
    expect(m.metadata.namespace).toBe('acme');
    expect(m.metadata.version).toBe('1.0.0');
    expect(m.metadata.license).toBe('MIT');
    expect(m.metadata.keywords).toHaveLength(2);
    expect(m.metadata.authors).toEqual([{ name: 'John Doe', email: 'john@example.com' }]);
    expect(m.marketplace?.visibility).toBe('public');
    expect(m.marketplace?.pricing?.model).toBe('per-call');
    expect(m.marketplace?.pricing?.price?.amount).toBe('0.001');
    expect(m.marketplace?.pricing?.freeQuota).toBe(100);
  });

  it('manifest with build and resources', () => {
    const m = parseManifest(`
apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: worker
spec:
  command: ["go", "run", "."]
  build:
    runtime: go:1.22
    context: ./src
  resources:
    cpu: "0.5"
    memory: 256Mi
    timeout: 5m
  tools:
    - name: process
      description: Process data
`);
    expect(m.spec.build).toEqual({ runtime: 'go:1.22', context: './src' });
    expect(m.spec.resources).toEqual({ cpu: '0.5', memory: '256Mi', timeout: 5 * 60_000 });
  });

  it('manifest with scaling', () => {
    const m = parseManifest(`
apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: scaled-worker
spec:
  command: ["node", "index.js"]
  scaling:
    minReplicas: 2
    maxReplicas: 10
    targetPending: 5
    scaleDownDelay: 30s
  tools:
    - name: work
      description: Do work
`);
    expect(m.spec.scaling).toMatchObject({ minReplicas: 2, maxReplicas: 10, targetPending: 5, scaleDownDelay: 30_000 });
  });

  it('manifest with tool contract computes the schema hash', () => {
    const m = parseManifest(`
apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: contract-pod
spec:
  command: ["python", "main.py"]
  tools:
    - name: greet
      description: Greet user
      contract:
        id: greet-v1
        version: "1.0"
      inputSchema:
        type: object
        properties:
          name:
            type: string
        required:
          - name
`);
    expect(m.spec.tools).toHaveLength(1);
    const t = m.spec.tools[0];
    expect(t.contract?.id).toBe('greet-v1');
    expect(t.contract?.version).toBe('1.0');
    expect(t.contract?.schema_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(t.contract?.schema_hash).toBe(computeSchemaHash('{"properties":{"name":{"type":"string"}},"required":["name"],"type":"object"}'));
    expect(t.inputSchema).toBeDefined();
  });

  it('manifest with pre-built image', () => {
    const m = parseManifest(`
apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: prebuilt
spec:
  image: ghcr.io/acme/tool:v1
  tools:
    - name: run
      description: Run tool
`);
    expect(m.spec.image).toBe('ghcr.io/acme/tool:v1');
  });

  it('invalid yaml', () => {
    expect(() =>
      parseManifest(`
apiVersion: mcp-meta/v1
kind: ToolPod
metadata: [invalid
`),
    ).toThrow(/^parse manifest: yaml: /);
  });

  it('wrong shapes are unmarshal errors', () => {
    expect(() => parseManifest('apiVersion: mcp-meta/v1\nmetadata: [a, b]\n')).toThrow(/^parse manifest: yaml: unmarshal errors:\n {2}/);
  });

  it('applies defaults', () => {
    const m = parseManifest(`
apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: defaults-test
spec:
  command: ["echo", "hello"]
  tools: []
`);
    expect(m.spec.startupTimeout).toBe(DefaultStartupTimeout);
    expect(m.spec.callTimeout).toBe(DefaultCallTimeout);
    expect(m.spec.shutdownTimeout).toBe(DefaultShutdownTimeout);
    expect([DefaultStartupTimeout, DefaultCallTimeout, DefaultShutdownTimeout]).toEqual([10_000, 30_000, 5_000]);
  });
});

describe('ValidateManifest', () => {
  it.each<[string, Manifest, number]>([
    ['valid manifest', mk({ ...base, metadata: { name: 'test' }, spec: { command: ['python', 'main.py'], tools: [tool('tool1')] } }), 0],
    ['invalid apiVersion', mk({ apiVersion: 'invalid/v1', kind: 'ToolPod', metadata: { name: 'test' }, spec: { command: ['echo'] } }), 1],
    ['invalid kind', mk({ apiVersion: 'mcp-meta/v1', kind: 'InvalidKind', metadata: { name: 'test' }, spec: { command: ['echo'] } }), 1],
    ['missing name', mk({ ...base, spec: { command: ['echo'] } }), 1],
    ['missing command and image', mk({ ...base, metadata: { name: 'test' } }), 1],
    ['image without command is valid', mk({ ...base, metadata: { name: 'test' }, spec: { image: 'test:latest' } }), 0],
    ['duplicate tool names', mk({ ...base, metadata: { name: 'test' }, spec: { command: ['echo'], tools: [tool('dup'), tool('dup')] } }), 1],
    ['empty tool name', mk({ ...base, metadata: { name: 'test' }, spec: { command: ['echo'], tools: [tool('')] } }), 1],
    ['invalid visibility', mk({ ...base, metadata: { name: 'test' }, spec: { command: ['echo'] }, marketplace: { visibility: 'invalid' } }), 1],
    ['invalid pricing model', mk({ ...base, metadata: { name: 'test' }, spec: { command: ['echo'] }, marketplace: { pricing: { model: 'invalid' } } }), 1],
    ['per-call without price', mk({ ...base, metadata: { name: 'test' }, spec: { command: ['echo'] }, marketplace: { pricing: { model: 'per-call' } } }), 1],
    ['subscription without tiers', mk({ ...base, metadata: { name: 'test' }, spec: { command: ['echo'] }, marketplace: { pricing: { model: 'subscription' } } }), 1],
    [
      'valid per-call pricing',
      mk({ ...base, metadata: { name: 'test' }, spec: { command: ['echo'] }, marketplace: { pricing: { model: 'per-call', price: { amount: '0.01', currency: 'USD' } } } }),
      0,
    ],
    ['invalid semver', mk({ ...base, metadata: { name: 'test', version: 'invalid' }, spec: { command: ['echo'] } }), 1],
    ['valid semver', mk({ ...base, metadata: { name: 'test', version: '1.2.3' }, spec: { command: ['echo'] } }), 0],
    ['semver with prerelease', mk({ ...base, metadata: { name: 'test', version: '1.0.0-beta.1' }, spec: { command: ['echo'] } }), 0],
  ])('%s', (_name, manifest, wantErrors) => {
    expect(validateManifest(manifest)).toHaveLength(wantErrors);
  });

  it('uses the Go messages', () => {
    expect(validateManifest(mk({ apiVersion: 'x', kind: 'y', spec: {} }))).toEqual([
      'invalid apiVersion: "x" (expected mcp-meta/v1)',
      'invalid kind: "y" (expected ToolPod or AgentPod)',
      'metadata.name is required',
      'spec.command, spec.image, or spec.runtimeBackend is required',
    ]);
  });
});

describe('ValidateForPublish', () => {
  const full: Partial<Metadata> = { name: 'test', namespace: 'acme', version: '1.0.0', description: 'A test tool' };
  const free: MarketplaceSpec = { pricing: { model: 'free' } };
  it.each<[string, Manifest, number]>([
    ['valid for publish', mk({ ...base, metadata: full, spec: { command: ['echo'] }, marketplace: free }), 0],
    ['missing namespace', mk({ ...base, metadata: { ...full, namespace: undefined }, spec: { command: ['echo'] }, marketplace: free }), 1],
    ['missing version', mk({ ...base, metadata: { ...full, version: undefined }, spec: { command: ['echo'] }, marketplace: free }), 1],
    ['missing description', mk({ ...base, metadata: { ...full, description: '' }, spec: { command: ['echo'] }, marketplace: free }), 1],
    ['missing pricing', mk({ ...base, metadata: full, spec: { command: ['echo'] } }), 1],
  ])('%s', (_name, manifest, wantErrors) => {
    expect(validateForPublish(manifest)).toHaveLength(wantErrors);
  });
});

describe('Duration', () => {
  const withTimeout = (value: string) =>
    parseManifest(`apiVersion: mcp-meta/v1\nkind: ToolPod\nmetadata:\n  name: d\nspec:\n  command: [x]\n  tools:\n    - name: t\n      timeout: "${value}"\n`).spec.tools[0].timeout;

  it.each<[string, string, number]>([
    ['seconds', '10s', 10_000],
    ['minutes', '5m', 5 * 60_000],
    ['milliseconds', '500ms', 500],
    ['hours', '2h', 2 * 3_600_000],
    ['complex', '1h30m', 90 * 60_000],
    ['empty', '', 0],
  ])('UnmarshalYAML: %s', (_name, value, want) => {
    expect(withTimeout(value)).toBe(want);
  });

  it('UnmarshalYAML: invalid', () => {
    expect(() => withTimeout('invalid')).toThrow(/invalid duration "invalid": time: invalid duration "invalid"/);
  });

  it('MarshalYAML', () => {
    expect(formatGoDuration(30_000)).toBe('30s');
    const m = parseManifest('apiVersion: mcp-meta/v1\nkind: ToolPod\nmetadata:\n  name: d\nspec:\n  command: [x]\n  callTimeout: 30s\n');
    expect(manifestToYaml(m)).toContain('callTimeout: 30s');
  });
});

describe('ComputeSchemaHash', () => {
  it.each<[string, unknown, string]>([
    ['empty schema', undefined, ''],
    ['empty bytes', '', ''],
    ['simple schema', '{"type":"object"}', 'sha256:'],
    ['invalid json', '{invalid}', ''],
  ])('%s', (_name, schema, want) => {
    const got = computeSchemaHash(schema);
    if (want === 'sha256:') expect(got).toMatch(/^sha256:.+/);
    else expect(got).toBe(want);
  });

  it('is deterministic', () => {
    const schema = '{"properties":{"name":{"type":"string"}},"type":"object"}';
    expect(computeSchemaHash(schema)).toBe(computeSchemaHash(schema));
  });

  it('normalizes JSON', () => {
    expect(computeSchemaHash('{"type": "object", "properties": {"name": {"type": "string"}}}')).toBe(
      computeSchemaHash('{"properties":{"name":{"type":"string"}},"type":"object"}'),
    );
    expect(computeSchemaHash({ type: 'object' })).toBe(computeSchemaHash('{"type":"object"}'));
  });
});

describe('Slug', () => {
  it.each<[string, string | undefined, string, string]>([
    ['with namespace', 'acme', 'linter', 'acme/linter'],
    ['without namespace', undefined, 'linter', 'linter'],
  ])('Slug: %s', (_name, namespace, podName, want) => {
    expect(manifestSlug(mk({ metadata: { name: podName, namespace } }))).toBe(want);
  });

  it.each<[string, string | undefined, string, string | undefined, string]>([
    ['full', 'acme', 'linter', '1.0.0', 'acme/linter@1.0.0'],
    ['no version', 'acme', 'linter', undefined, 'acme/linter'],
    ['no namespace', undefined, 'linter', '1.0.0', 'linter@1.0.0'],
    ['minimal', undefined, 'linter', undefined, 'linter'],
  ])('VersionedSlug: %s', (_name, namespace, podName, version, want) => {
    expect(manifestVersionedSlug(mk({ metadata: { name: podName, namespace, version } }))).toBe(want);
  });
});

describe('isValidSemver', () => {
  it.each<[string, boolean]>([
    ['1.0.0', true],
    ['1.0', true],
    ['0.1.0', true],
    ['1.0.0-alpha', true],
    ['1.0.0-beta.1', true],
    ['10.20.30', true],
    ['', false],
    ['invalid', false],
    ['v1.0.0', false],
    ['1', false],
  ])('%s → %s', (version, want) => {
    expect(isValidSemver(version)).toBe(want);
  });
});
