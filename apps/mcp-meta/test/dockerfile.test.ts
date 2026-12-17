import { describe, expect, it } from 'vitest';
import { DockerfileGenerator, detectRuntime, formatCommand, newDockerfileGenerator, supportedRuntimes } from '@/build/dockerfile';
import type { Manifest, PodSpec } from '@/registry/manifest';

/** A manifest like the Go struct literals in dockerfile_test.go (zero values elsewhere). */
function manifest(name: string, spec: Partial<PodSpec> = {}, labels?: Record<string, string>): Manifest {
  return {
    apiVersion: 'mcp-meta/v1',
    kind: 'ToolPod',
    metadata: { name, description: '', ...(labels ? { labels } : {}) },
    spec: {
      name,
      runtime: '',
      command: [],
      workdir: '',
      env: {},
      startupTimeout: 0,
      callTimeout: 0,
      shutdownTimeout: 0,
      preWarm: false,
      tools: [],
      ...spec,
    },
  };
}

describe('DockerfileGenerator (Go: build/dockerfile_test.go)', () => {
  const g = new DockerfileGenerator();

  it('newDockerfileGenerator returns a generator', () => {
    expect(newDockerfileGenerator()).toBeInstanceOf(DockerfileGenerator);
  });

  it('generates a Python Dockerfile', () => {
    const df = g.generate(manifest('python-tool', { command: ['python', 'main.py'], build: { runtime: 'python:3.12' } }));
    for (const check of ['FROM python:3.12-slim', 'WORKDIR /app', 'COPY', 'CMD ["python", "main.py"]']) expect(df).toContain(check);
  });

  it('uses the uv image when the command is uv', () => {
    const df = g.generate(manifest('uv-tool', { command: ['uv', 'run', 'main.py'], build: { runtime: 'python:3.11' } }));
    expect(df).toContain('ghcr.io/astral-sh/uv');
    expect(df).toContain('uv sync');
  });

  it('generates a multi-stage Go Dockerfile', () => {
    const df = g.generate(manifest('go-tool', { command: ['./server'], build: { runtime: 'go:1.22' } }));
    for (const check of ['FROM golang:1.22-alpine AS builder', 'go mod download', 'CGO_ENABLED=0', 'FROM alpine:latest', 'COPY --from=builder', 'CMD ["./server"]']) {
      expect(df).toContain(check);
    }
  });

  it('generates a Node Dockerfile', () => {
    const df = g.generate(manifest('node-tool', { command: ['node', 'index.js'], build: { runtime: 'node:20' } }));
    for (const check of ['FROM node:20-alpine', 'WORKDIR /app', 'COPY package*.json', 'npm ci', 'CMD ["node", "index.js"]']) expect(df).toContain(check);
  });

  it('documents resource limits as comments', () => {
    const df = g.generate(manifest('resource-tool', { command: ['python', 'main.py'], build: { runtime: 'python:3.12' }, resources: { cpu: '0.5', memory: '256Mi' } }));
    expect(df).toContain('# Memory: 256Mi');
    expect(df).toContain('# CPU: 0.5');
  });

  it('refuses a custom Dockerfile', () => {
    expect(() => g.generate(manifest('custom', { command: ['./app'], build: { dockerfile: './Dockerfile.custom' } }))).toThrow('custom Dockerfile');
  });

  it('refuses a pre-built image', () => {
    expect(() => g.generate(manifest('prebuilt', { image: 'ghcr.io/acme/tool:v1' }))).toThrow('pre-built image');
  });

  it('rejects an unsupported runtime', () => {
    expect(() => g.generate(manifest('rust-tool', { command: ['./app'], build: { runtime: 'rust:1.70' } }))).toThrow('unsupported runtime');
  });

  it('fails when the runtime cannot be determined', () => {
    expect(() => g.generate(manifest('no-runtime', { command: ['./unknown'] }))).toThrow('cannot determine runtime');
  });

  it.each([
    ['python:3.11', 'python:3.11-slim'],
    ['go:1.21', 'golang:1.21-alpine'],
    ['node:18', 'node:18-alpine'],
  ])('extracts the version from %s', (runtime, want) => {
    expect(g.generate(manifest('test', { command: ['echo'], build: { runtime } }))).toContain(want);
  });

  it.each([
    ['python', 'python:3.12-slim'],
    ['go', 'golang:1.22-alpine'],
    ['node', 'node:20-alpine'],
  ])('falls back to the default version for %s', (runtime, want) => {
    expect(g.generate(manifest('test', { command: ['echo'], build: { runtime } }))).toContain(want);
  });

  it('writes the header comment with the tool name', () => {
    const df = g.generate(manifest('my-cool-tool', { command: ['python', 'main.py'], build: { runtime: 'python:3.12' } }));
    expect(df).toContain('# Auto-generated Dockerfile for my-cool-tool');
  });

  it('accepts resources with only a timeout', () => {
    expect(() => g.generate(manifest('timeout-tool', { command: ['python', 'main.py'], build: { runtime: 'python:3.12' }, resources: { timeout: 300_000 } }))).not.toThrow();
  });
});

describe('detectRuntime', () => {
  it.each<[string, Manifest, string]>([
    ['from build.runtime', manifest('', { build: { runtime: 'python:3.11' } }), 'python:3.11'],
    ['from spec.runtime (legacy)', manifest('', { runtime: 'go:1.21' }), 'go:1.21'],
    ['from python command', manifest('', { command: ['python', 'main.py'] }), 'python:3.12'],
    ['from python3 command', manifest('', { command: ['python3', 'main.py'] }), 'python:3.12'],
    ['from uv command', manifest('', { command: ['uv', 'run', 'main.py'] }), 'python:3.12'],
    ['from go command', manifest('', { command: ['go', 'run', '.'] }), 'go:1.22'],
    ['from node command', manifest('', { command: ['node', 'index.js'] }), 'node:20'],
    ['from npm command', manifest('', { command: ['npm', 'start'] }), 'node:20'],
    ['from npx command', manifest('', { command: ['npx', 'ts-node', 'index.ts'] }), 'node:20'],
    ['from language label - python', manifest('', {}, { language: 'python' }), 'python:3.12'],
    ['from language label - go', manifest('', {}, { language: 'go' }), 'go:1.22'],
    ['from language label - golang', manifest('', {}, { language: 'golang' }), 'go:1.22'],
    ['from language label - node', manifest('', {}, { language: 'node' }), 'node:20'],
    ['from language label - javascript', manifest('', {}, { language: 'javascript' }), 'node:20'],
    ['from language label - typescript', manifest('', {}, { language: 'typescript' }), 'node:20'],
    ['unknown command', manifest('', { command: ['./custom-binary'] }), ''],
    ['empty manifest', manifest(''), ''],
    ['build.runtime takes precedence', manifest('', { build: { runtime: 'python:3.10' }, runtime: 'go:1.21', command: ['node', 'index.js'] }), 'python:3.10'],
  ])('%s', (_name, m, want) => {
    expect(detectRuntime(m)).toBe(want);
  });
});

describe('formatCommand', () => {
  it.each<[string, string[], string]>([
    ['empty', [], '["node", "index.js"]'],
    ['single', ['./server'], '["./server"]'],
    ['multiple', ['python', '-m', 'main'], '["python", "-m", "main"]'],
    ['with spaces', ['echo', 'hello world'], '["echo", "hello world"]'],
  ])('%s', (_name, cmd, want) => {
    expect(formatCommand(cmd)).toBe(want);
  });
});

describe('supportedRuntimes', () => {
  it('lists python, go and node with their fields', () => {
    const runtimes = supportedRuntimes();
    expect(runtimes).toHaveLength(3);
    for (const r of runtimes) {
      expect(r.baseImage).not.toBe('');
      expect(r.defaultFiles.length).toBeGreaterThan(0);
      expect(r.startCommand.length).toBeGreaterThan(0);
    }
    expect(runtimes.map((r) => r.name).sort()).toEqual(['go', 'node', 'python']);
  });
});
