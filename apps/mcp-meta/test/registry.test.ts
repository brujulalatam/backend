import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseManifest } from '@/registry/manifest';
import { Registry, ToolNotFoundError } from '@/registry/registry';

// Go: internal/registry/registry_test.go.
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'mcp-meta-registry-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string): string {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function pod(name: string, tools: [string, string][] = [], extra = ''): string {
  const toolLines = tools.length === 0 ? '  tools: []\n' : '  tools:\n' + tools.map(([n, d]) => `    - name: ${n}\n      description: ${d}\n`).join('');
  return `apiVersion: mcp-meta/v1\nkind: ToolPod\nmetadata:\n  name: ${name}\nspec:\n  command: ["echo"]\n${extra}${toolLines}`;
}

describe('Registry', () => {
  it('New has no tools', () => {
    expect(new Registry().allTools()).toHaveLength(0);
  });

  it('LoadManifests: single file', () => {
    const file = write(
      'test.yaml',
      `
apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: test-pod
spec:
  command: ["echo", "hello"]
  tools:
    - name: greet
      description: Greet the user
      inputSchema:
        type: object
        properties:
          name:
            type: string
`,
    );
    const r = new Registry();
    r.loadManifests(file);
    const tools = r.allTools();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('test-pod.greet');
    expect(JSON.stringify(tools[0].inputSchema)).toBe('{"properties":{"name":{"type":"string"}},"type":"object"}');
  });

  it('LoadManifests: directory with .yaml and .yml', () => {
    write('pod1.yaml', pod('pod1', [['tool1', 'Tool 1']]));
    write('pod2.yml', pod('pod2', [['tool2', 'Tool 2'], ['tool3', 'Tool 3']]));
    const r = new Registry();
    r.loadManifests(dir);
    expect(r.allTools()).toHaveLength(3);
  });

  it('LoadManifests: nested directory', () => {
    write('subdir/nested.yaml', pod('nested-pod', [['nested-tool', 'Nested tool']]));
    const r = new Registry();
    r.loadManifests(dir);
    expect(r.allTools()).toHaveLength(1);
  });

  it('LoadManifests: duplicate pod name fails', () => {
    write('dup1.yaml', pod('duplicate'));
    write('dup2.yaml', pod('duplicate'));
    expect(() => new Registry().loadManifests(dir)).toThrow(`load ${path.join(dir, 'dup2.yaml')}: duplicate pod name: duplicate`);
  });

  it('LoadManifests: invalid manifest fails', () => {
    write('invalid.yaml', pod('invalid').replace('mcp-meta/v1', 'invalid/v1'));
    expect(() => new Registry().loadManifests(dir)).toThrow(`load ${path.join(dir, 'invalid.yaml')}: invalid apiVersion: "invalid/v1" (expected mcp-meta/v1)`);
  });

  it('LoadManifests: nonexistent path fails', () => {
    expect(() => new Registry().loadManifests('/nonexistent/path')).toThrow(/^stat path \/nonexistent\/path: /);
  });

  it('LoadManifests: relative workdir becomes absolute', () => {
    const file = write('manifest.yaml', pod('workdir-pod', [['work', 'Do work']], '  workdir: ./src\n'));
    const r = new Registry();
    r.loadManifests(file);
    const spec = r.getPodSpec('workdir-pod');
    expect(spec).toBeDefined();
    expect(path.isAbsolute(spec!.workdir)).toBe(true);
    expect(spec!.workdir).toBe(path.join(dir, 'src'));
  });

  it('ResolveTool: fully qualified name', () => {
    write('manifest.yaml', pod('my-pod', [['my-tool', 'My tool']]));
    const r = new Registry();
    r.loadManifests(dir);
    const { spec, tool } = r.resolveTool('my-pod.my-tool');
    expect(spec).toBeDefined();
    expect(tool.name).toBe('my-tool');
  });

  it('ResolveTool: unambiguous short name', () => {
    write('manifest.yaml', pod('my-pod', [['unique-tool', 'Unique tool']]));
    const r = new Registry();
    r.loadManifests(dir);
    const { spec, tool } = r.resolveTool('unique-tool');
    expect(tool.name).toBe('unique-tool');
    expect(spec.name).toBe('my-pod');
  });

  it('ResolveTool: ambiguous short name', () => {
    write('pod1.yaml', pod('pod1', [['shared', 'Shared tool 1']]));
    write('pod2.yaml', pod('pod2', [['shared', 'Shared tool 2']]));
    const r = new Registry();
    r.loadManifests(dir);
    expect(() => r.resolveTool('shared')).toThrow('ambiguous tool name "shared": matches [pod1.shared pod2.shared]');
    expect(r.resolveTool('pod1.shared').tool.description).toBe('Shared tool 1');
  });

  it('ResolveTool: not found', () => {
    expect(() => new Registry().resolveTool('nonexistent')).toThrow(ToolNotFoundError);
    expect(() => new Registry().resolveTool('nonexistent')).toThrow('tool not found: nonexistent');
  });

  it('GetPodSpec', () => {
    write('manifest.yaml', pod('my-pod', [], '  callTimeout: 60s\n'));
    const r = new Registry();
    r.loadManifests(dir);
    const spec = r.getPodSpec('my-pod');
    expect(spec?.name).toBe('my-pod');
    expect(spec?.callTimeout).toBe(60_000);
    expect(r.getPodSpec('nonexistent')).toBeUndefined();
  });

  it('PodsToPreWarm', () => {
    write('warm.yaml', pod('warm-pod', [], '  preWarm: true\n'));
    write('cold.yaml', pod('cold-pod', [], '  preWarm: false\n'));
    write('default.yaml', pod('default-pod'));
    const r = new Registry();
    r.loadManifests(dir);
    const pods = r.podsToPreWarm();
    expect(pods).toHaveLength(1);
    expect(pods[0].name).toBe('warm-pod');
  });

  it('Validate: all valid', () => {
    write('valid.yaml', pod('valid-pod', [['valid-tool', 'Valid tool']]));
    const r = new Registry();
    r.loadManifests(dir);
    expect(r.validate()).toEqual([]);
  });

  it('AllTools: default input schema', () => {
    write('manifest.yaml', pod('my-pod', [['no-schema', 'Tool without schema']]));
    const r = new Registry();
    r.loadManifests(dir);
    const tools = r.allTools();
    expect(tools).toHaveLength(1);
    expect(JSON.stringify(tools[0].inputSchema)).toBe('{"type":"object"}');
  });

  it('ignores non-YAML files', () => {
    write('readme.md', '# Readme');
    write('config.json', '{}');
    write('pod.yaml', pod('my-pod'));
    const r = new Registry();
    r.loadManifests(dir);
    expect(r.getPodSpec('my-pod')).toBeDefined();
  });
});

describe('Registry additions of the port', () => {
  it('replaces ${PODS_DIR} in command and workdir', () => {
    write('p.yaml', 'apiVersion: mcp-meta/v1\nkind: ToolPod\nmetadata:\n  name: p\nspec:\n  command: ["node", "${PODS_DIR}/p/dist/main.js"]\n  workdir: ${PODS_DIR}/p\n  tools: []\n');
    const podsDir = path.join(dir, 'pods');
    const r = new Registry({ podsDir });
    r.loadManifests(dir);
    const spec = r.getPodSpec('p')!;
    expect(spec.command).toEqual(['node', `${podsDir}/p/dist/main.js`]);
    expect(spec.workdir).toBe(`${podsDir}/p`);
  });

  it('registers and unregisters pods at runtime', () => {
    const r = new Registry();
    r.registerManifest(parseManifest(pod('live', [['t', 'T']])));
    expect(r.resolveTool('live.t').tool.name).toBe('t');
    r.registerManifest(parseManifest(pod('live', [['u', 'U']])));
    expect(() => r.resolveTool('live.t')).toThrow('tool not found: live.t');
    r.unregisterPod('live');
    expect(r.getPodSpec('live')).toBeUndefined();
    expect(() => r.unregisterPod('live')).toThrow('pod not found: live');
  });

  it('lists agent pods sorted by name', () => {
    const agent = (name: string) =>
      `apiVersion: mcp-meta/v1\nkind: AgentPod\nmetadata:\n  name: ${name}\nspec:\n  command: [x]\n  agentCard:\n    name: ${name}\n    description: d\n  skills:\n    - id: s-${name}\n      name: S\n      description: d\n      mapToTools: [t]\n  tools:\n    - name: t\n`;
    write('b.yaml', agent('beta'));
    write('a.yaml', agent('alpha'));
    write('c.yaml', pod('tool-pod'));
    const r = new Registry();
    r.loadManifests(dir);
    expect(r.allAgentPods().map((s) => s.name)).toEqual(['alpha', 'beta']);
  });
});
