import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Context } from '@/common/context';
import { discardLogger } from '@/common/logger';
import { Builder, containerBin, generateDockerfile, type CommandRunner } from '@/deploy/builder';
import { copyDir, Deployer, DeployResult, DeployStatus, FORWARDED_ENV_VARS } from '@/deploy/deploy';
import { deployRecordToJSON, DeployStore, type DeployRecord } from '@/deploy/store';
import { Tester } from '@/deploy/tester';
import { parseManifest } from '@/registry/manifest';
import { Registry } from '@/registry/registry';

const logger = discardLogger();

/** A minimal JSON-RPC pod: ping, echo, a failing tool, a crashing tool and shutdown. */
const POD_SCRIPT = `
import { createInterface } from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  switch (req.method) {
    case 'ping': return send({ id: req.id, result: { status: process.env.PING_STATUS || 'ok' } });
    case 'shutdown': send({ id: req.id, result: {} }); return process.exit(0);
    case 'echo': return send({ id: req.id, result: { echoed: req.params } });
    case 'needs_args': return send({ id: req.id, error: { code: -32602, message: 'missing query' } });
    case 'crash': return process.exit(3);
    default: return send({ id: req.id, error: { code: -32601, message: 'method not found: ' + req.method } });
  }
});
`;

function manifestYaml(name: string, opts: { language?: string; env?: Record<string, string>; tools?: string[]; apiVersion?: string } = {}): string {
  const tools = (opts.tools ?? ['echo']).map((t) => `    - name: ${t}\n      description: ${t} tool\n`).join('');
  const env = opts.env ? '  env:\n' + Object.entries(opts.env).map(([k, v]) => `    ${k}: "${v}"\n`).join('') : '';
  return (
    `apiVersion: ${opts.apiVersion ?? 'mcp-meta/v1'}\nkind: ToolPod\nmetadata:\n  name: ${name}\n  description: test agent\nspec:\n` +
    `  command: ["node", "main.mjs"]\n` +
    (opts.language ? `  language: ${opts.language}\n` : '') +
    env +
    `  callTimeout: 5s\n  shutdownTimeout: 2s\n  tools:\n${tools}`
  );
}

let tmp: string;
let dataDir: string;
let store: DeployStore;
let registry: Registry;
const savedEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'mcp-meta-deploy-'));
  dataDir = path.join(tmp, 'data');
  store = DeployStore.open(dataDir);
  registry = new Registry();
  for (const key of FORWARDED_ENV_VARS) delete process.env[key];
});

afterEach(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
  process.env = { ...savedEnv };
});

function source(name: string, yaml: string, script = POD_SCRIPT): string {
  const dir = path.join(tmp, 'src-' + name);
  mkdirSync(path.join(dir, 'lib'), { recursive: true });
  writeFileSync(path.join(dir, 'manifest.yaml'), yaml);
  writeFileSync(path.join(dir, 'main.mjs'), script);
  writeFileSync(path.join(dir, 'lib', 'extra.txt'), 'nested');
  return dir;
}

function record(agent: string, version: number, createdAt: string, status = DeployStatus.Success): DeployRecord {
  return {
    id: `deploy-${agent}-${version}`,
    agent,
    version,
    status,
    steps: [{ step: 'validate', status: 'pass', durationMs: 1 }],
    failedStep: '',
    error: '',
    manifestYaml: 'kind: ToolPod',
    imageTag: '',
    createdAt: new Date(createdAt),
    durationMs: 12,
  };
}

describe('DeployStore', () => {
  it('creates registry.db and round-trips records', () => {
    expect(existsSync(path.join(dataDir, 'registry.db'))).toBe(true);
    store.create(record('a', 1, '2026-12-17T10:00:00Z'));
    store.create(record('a', 2, '2026-12-17T11:00:00Z', DeployStatus.Failed));
    store.create(record('b', 1, '2026-12-17T12:00:00Z'));

    const got = store.get('deploy-a-1');
    expect(got).toMatchObject({ agent: 'a', version: 1, status: 'success', manifestYaml: 'kind: ToolPod', durationMs: 12 });
    expect(got.steps).toEqual([{ step: 'validate', status: 'pass', durationMs: 1 }]);
    expect(got.createdAt.toISOString()).toBe('2026-12-17T10:00:00.000Z');
    expect(store.latestByAgent('a').version).toBe(2);
    expect(store.listByAgent('a')!.map((r) => r.version)).toEqual([2, 1]);
    expect(store.listByAgent('nobody')).toBeNull();
    expect(store.listAll()!.map((r) => `${r.agent}@${r.version}`)).toEqual(['b@1', 'a@2']);
    expect(store.nextVersion('a')).toBe(3);
    expect(store.nextVersion('new')).toBe(1);
    expect(store.agentDir('a', 3)).toBe(path.join(dataDir, 'a', 'v3'));

    store.delete('a');
    expect(store.listByAgent('a')).toBeNull();
    expect(() => store.get('deploy-a-1')).toThrow('sql: no rows in result set');
  });

  it('serializes records with the Go json tags', () => {
    const json = deployRecordToJSON(record('a', 1, '2026-12-17T10:00:00Z'));
    expect(Object.keys(json)).toEqual(['id', 'agent', 'version', 'status', 'steps', 'manifest_yaml', 'created_at', 'total_duration_ms']);
    expect(json.created_at).toBe('2026-12-17T10:00:00Z');
    expect(json.steps).toEqual([{ step: 'validate', status: 'pass', duration_ms: 1 }]);
  });

  it('fails to open when the data dir is a file', () => {
    const file = path.join(tmp, 'not-a-dir');
    writeFileSync(file, 'x');
    expect(() => DeployStore.open(file)).toThrow(/^(create data dir|open database): /);
  });
});

describe('Builder', () => {
  it('generates the language Dockerfiles with sorted ENV lines', () => {
    const spec = parseManifest(manifestYaml('x', { language: 'python', env: { ZED: '1', ALPHA: '2' } })).spec;
    const df = generateDockerfile(spec);
    expect(df.startsWith('FROM python:3.13-slim\nWORKDIR /app\n')).toBe(true);
    expect(df).toContain('COPY . .\nENV ALPHA=2\nENV ZED=1\nCMD ["sleep", "infinity"]\n');
    expect(generateDockerfile({ ...spec, language: 'go' })).toContain('FROM golang:1.25 AS builder\n');
    expect(generateDockerfile({ ...spec, language: 'node' })).toContain('FROM node:22-slim\n');
    expect(generateDockerfile({ ...spec, language: 'rust' })).toContain('FROM rust:1.85-slim AS builder\n');
    expect(generateDockerfile({ ...spec, language: 'custom' })).toBe('');
  });

  it('runs <bin> build and reports failures like Go', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (bin, args) => {
      calls.push([bin, ...args]);
      return { output: 'step 1/3\nboom\n', error: 'exit status 1' };
    };
    const dir = source('b', manifestYaml('b', { language: 'node' }));
    const spec = parseManifest(manifestYaml('b', { language: 'node' })).spec;
    await expect(new Builder(logger, runner, () => 'podman').build(dir, spec, 'mcp-meta/b:v1')).rejects.toThrow(
      'docker build failed: exit status 1\nstep 1/3\nboom\n',
    );
    expect(calls).toEqual([['podman', 'build', '-t', 'mcp-meta/b:v1', '-f', path.join(dir, 'Dockerfile.mcp-meta'), dir]]);
    expect(readFileSync(path.join(dir, 'Dockerfile.mcp-meta'), 'utf8')).toContain('FROM node:22-slim');
  });

  it('creates a venv for Python after a successful build', async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (bin, args) => {
      calls.push([bin, ...args].join(' '));
      return { output: `${bin} ok\n` };
    };
    const dir = source('py', manifestYaml('py', { language: 'python' }));
    writeFileSync(path.join(dir, 'requirements.txt'), 'requests\n');
    const spec = parseManifest(manifestYaml('py', { language: 'python' })).spec;
    const result = await new Builder(logger, runner, () => 'docker').build(dir, spec, 'mcp-meta/py:v1');
    expect(result.imageTag).toBe('mcp-meta/py:v1');
    expect(calls[1]).toBe(`python3 -m venv ${path.join(dir, '.venv')}`);
    expect(calls[2]).toBe(`${path.join(dir, '.venv', 'bin', 'pip')} install --no-cache-dir -r ${path.join(dir, 'requirements.txt')}`);
    expect(result.buildLog).toContain('\n--- venv ---\npython3 ok\n');
  });

  it('reads the container binary from MCP_META_CONTAINER_BIN', () => {
    delete process.env.MCP_META_CONTAINER_BIN;
    expect(containerBin()).toBe('docker');
    process.env.MCP_META_CONTAINER_BIN = 'podman';
    expect(containerBin()).toBe('podman');
  });
});

describe('copyDir', () => {
  it('copies nested trees and reports Go-style errors', () => {
    const src = source('copy', manifestYaml('copy'));
    const dst = path.join(tmp, 'copy-out');
    copyDir(src, dst);
    expect(readFileSync(path.join(dst, 'lib', 'extra.txt'), 'utf8')).toBe('nested');
    expect(() => copyDir(path.join(tmp, 'missing'), path.join(tmp, 'x'))).toThrow(`open ${path.join(tmp, 'missing')}: no such file or directory`);
  });
});

describe('Deployer', () => {
  const ctx = Context.background();

  it('fails validation when manifest.yaml is missing', async () => {
    const dir = path.join(tmp, 'empty');
    mkdirSync(dir);
    const result = await new Deployer(store, registry, logger).deploy(ctx, { sourceDir: dir });
    const json = result.toJSON();
    expect(json).toMatchObject({ agent: '', version: 0, status: 'failed', failed_step: 'validate' });
    expect(json.error).toBe(`read manifest: open ${path.join(dir, 'manifest.yaml')}: no such file or directory`);
    expect(Object.keys(json)).toEqual(['id', 'agent', 'version', 'status', 'steps', 'failed_step', 'error', 'total_duration_ms']);
    expect(String(json.id)).toMatch(/^deploy-[0-9a-f]{16}$/);
    expect(store.listAll()).toBeNull();
  });

  it('reports parse and validation errors with the Go prefixes', async () => {
    const deployer = new Deployer(store, registry, logger);
    const parse = await deployer.deploy(ctx, { manifestData: 'kind: [' });
    expect(parse.error).toMatch(/^parse manifest: parse manifest: yaml: /);
    const invalid = await deployer.deploy(ctx, { manifestData: manifestYaml('bad', { apiVersion: 'v0' }) });
    expect(invalid.error).toBe('validation: invalid apiVersion: "v0" (expected mcp-meta/v1)');
  });

  it('fails the prepare step when the source dir is missing', async () => {
    const result = await new Deployer(store, registry, logger).deploy(ctx, { manifestData: manifestYaml('prep') });
    expect(result.failedStep).toBe('prepare');
    expect(result.error).toBe('open : no such file or directory');
    expect(result.toJSON().steps).toEqual([
      { step: 'validate', status: 'pass', duration_ms: expect.any(Number) },
      { step: 'prepare', status: 'fail', duration_ms: 0, error: 'open : no such file or directory' },
    ]);
  });

  it('deploys, smoke-tests and registers an agent', async () => {
    process.env.LLM_MODEL = 'test-model';
    const yaml = manifestYaml('echo-agent', { tools: ['echo', 'needs_args'], env: { LLM_MODEL: 'kept' } });
    const dir = source('ok', yaml);
    const result = await new Deployer(store, registry, logger).deploy(ctx, { sourceDir: dir, manifestData: yaml });
    const json = result.toJSON();
    expect(json.status).toBe('success');
    expect(json.agent).toBe('echo-agent');
    expect(json.version).toBe(1);
    const steps = json.steps as Record<string, unknown>[];
    expect(steps.map((s) => `${s.step}:${s.status}`)).toEqual(['validate:pass', 'build:pass', 'test:pass', 'register:pass']);
    expect(steps[1].details).toBe('skipped (no language or custom)');
    expect(steps[2].details).toEqual({ ping: true, tools: { echo: 'pass', needs_args: 'error: missing query' } });

    const resolved = registry.resolveTool('echo-agent.echo');
    expect(resolved.spec.env.LLM_MODEL).toBe('kept');
    expect(resolved.spec.runtimeBackend).toBeUndefined();
    expect(existsSync(path.join(store.agentDir('echo-agent', 1), 'lib', 'extra.txt'))).toBe(true);

    const saved = store.latestByAgent('echo-agent');
    expect(saved).toMatchObject({ id: result.id, status: 'success', manifestYaml: yaml, imageTag: '' });
    expect(saved.steps).toHaveLength(4);

    const again = await new Deployer(store, registry, logger).deploy(ctx, { sourceDir: dir });
    expect(again.version).toBe(2);
  });

  it('forwards env vars that the manifest does not set', async () => {
    process.env.TAVILY_API_KEY = 'tvly-test';
    const yaml = manifestYaml('fwd');
    const result = await new Deployer(store, registry, logger).deploy(ctx, { sourceDir: source('fwd', yaml) });
    expect(result.status).toBe(DeployStatus.Success);
    expect(registry.getPodSpec('fwd')?.env.TAVILY_API_KEY).toBe('tvly-test');
  });

  it('fails the test step when ping is not ok, and persists the result', async () => {
    const yaml = manifestYaml('sick', { env: { PING_STATUS: 'degraded' } });
    const result = await new Deployer(store, registry, logger).deploy(ctx, { sourceDir: source('sick', yaml) });
    expect(result.failedStep).toBe('test');
    expect(result.error).toBe('ping did not return status:ok, got: {"status":"degraded"}');
    expect(result.steps![2].details).toEqual({ ping: false, tools: {} });
    expect(store.latestByAgent('sick').status).toBe('failed');
    expect(registry.getPodSpec('sick')).toBeUndefined();
  });

  it('fails the test step when a tool crashes the pod', async () => {
    const yaml = manifestYaml('crashy', { tools: ['echo', 'crash'] });
    const result = await new Deployer(store, registry, logger).deploy(ctx, { sourceDir: source('crashy', yaml) });
    expect(result.failedStep).toBe('test');
    expect(result.error).toMatch(/^pod crashed during tool crash: /);
  });

  it('builds language agents and points the registered spec at the image', async () => {
    const runner: CommandRunner = async () => ({ output: 'built\n' });
    const deployer = new Deployer(store, registry, logger, { builder: new Builder(logger, runner, () => 'docker'), tester: new Tester(logger) });
    const yaml = manifestYaml('imgagent', { language: 'node' });
    const result = await deployer.deploy(ctx, { sourceDir: source('img', yaml) });
    expect(result.status).toBe('success');
    expect(result.steps![1].details).toBe('mcp-meta/imgagent:v1');
    const spec = registry.getPodSpec('imgagent')!;
    expect(spec).toMatchObject({ runtimeBackend: 'docker', image: 'mcp-meta/imgagent:v1', workdir: '/app' });
  });

  it('stops at a failed build', async () => {
    const runner: CommandRunner = async () => ({ output: 'no daemon\n', error: 'exit status 1' });
    const deployer = new Deployer(store, registry, logger, { builder: new Builder(logger, runner, () => 'docker') });
    const result = await deployer.deploy(ctx, { sourceDir: source('nobuild', manifestYaml('nobuild', { language: 'go' })) });
    expect(result.failedStep).toBe('build');
    expect(result.error).toBe('docker build failed: exit status 1\nno daemon\n');
    expect(store.latestByAgent('nobuild').failedStep).toBe('build');
  });

  it('undeploys: unknown agents only log, records are removed', async () => {
    const deployer = new Deployer(store, registry, logger);
    const yaml = manifestYaml('gone');
    await deployer.deploy(ctx, { sourceDir: source('gone', yaml) });
    expect(registry.getPodSpec('gone')).toBeDefined();
    deployer.undeploy('gone');
    expect(registry.getPodSpec('gone')).toBeUndefined();
    expect(store.listByAgent('gone')).toBeNull();
    expect(() => deployer.undeploy('never-deployed')).not.toThrow();
  });

  it('DeployResult JSON keeps the Go field order and omitempty rules', () => {
    const r = new DeployResult('deploy-0011223344556677');
    r.agent = 'a';
    r.version = 3;
    r.status = DeployStatus.Success;
    r.steps = [{ step: 'build', status: 'pass', durationMs: 5, details: 'img' }];
    r.durationMs = 42;
    expect(JSON.stringify(r)).toBe(
      '{"id":"deploy-0011223344556677","agent":"a","version":3,"status":"success","steps":[{"step":"build","status":"pass","duration_ms":5,"details":"img"}],"total_duration_ms":42}',
    );
  });
});
