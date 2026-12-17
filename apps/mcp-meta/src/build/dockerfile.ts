import path from 'node:path';
import type { Manifest } from '@/registry/manifest';

/** Generates Dockerfiles for tool projects (Go: internal/build). */
export class DockerfileGenerator {
  /** Returns the Dockerfile text, or throws when the manifest should not get a generated one. */
  generate(manifest: Manifest): string {
    if (manifest.spec.build?.dockerfile) throw new Error('custom Dockerfile specified, not generating');
    if (manifest.spec.image) throw new Error('pre-built image specified, not generating');
    const runtime = detectRuntime(manifest);
    if (runtime === '') throw new Error('cannot determine runtime from manifest');
    if (runtime.startsWith('python')) return generatePythonDockerfile(manifest, runtime);
    if (runtime.startsWith('go')) return generateGoDockerfile(manifest, runtime);
    if (runtime.startsWith('node')) return generateNodeDockerfile(manifest, runtime);
    throw new Error(`unsupported runtime: ${runtime}`);
  }
}

export function newDockerfileGenerator(): DockerfileGenerator {
  return new DockerfileGenerator();
}

/** build.runtime, then spec.runtime, then the command binary, then the "language" label. */
export function detectRuntime(m: Manifest): string {
  if (m.spec.build?.runtime) return m.spec.build.runtime;
  if (m.spec.runtime) return m.spec.runtime;
  if (m.spec.command.length > 0) {
    switch (path.basename(m.spec.command[0])) {
      case 'python':
      case 'python3':
      case 'uv':
        return 'python:3.12';
      case 'go':
        return 'go:1.22';
      case 'node':
      case 'npm':
      case 'npx':
        return 'node:20';
    }
  }
  const lang = m.metadata.labels?.language;
  if (lang !== undefined) {
    switch (lang) {
      case 'python':
        return 'python:3.12';
      case 'go':
      case 'golang':
        return 'go:1.22';
      case 'node':
      case 'javascript':
      case 'typescript':
        return 'node:20';
    }
  }
  return '';
}

function versionFrom(runtime: string, fallback: string): string {
  const parts = runtime.split(':');
  return parts.length === 2 ? parts[1] : fallback;
}

function resourceComments(m: Manifest): string {
  if (!m.spec.resources) return '';
  let out = '# Resource limits configured in manifest\n';
  if (m.spec.resources.memory) out += `# Memory: ${m.spec.resources.memory}\n`;
  if (m.spec.resources.cpu) out += `# CPU: ${m.spec.resources.cpu}\n`;
  return out + '\n';
}

function generatePythonDockerfile(m: Manifest, runtime: string): string {
  const pythonVersion = versionFrom(runtime, '3.12');
  const useUV = m.spec.command.length > 0 && m.spec.command[0] === 'uv';
  let out = `# Auto-generated Dockerfile for ${m.metadata.name}
# Runtime: Python ${pythonVersion}

`;
  if (useUV) {
    out += `FROM ghcr.io/astral-sh/uv:python${pythonVersion}-bookworm-slim

# Set working directory
WORKDIR /app

# Copy dependency files first for caching
COPY pyproject.toml ./
COPY uv.lock* ./

# Install dependencies
RUN uv sync --frozen --no-dev

# Copy application code
COPY . .

`;
  } else {
    out += `FROM python:${pythonVersion}-slim

# Set working directory
WORKDIR /app

# Install dependencies
COPY requirements.txt* pyproject.toml* ./
RUN pip install --no-cache-dir -r requirements.txt 2>/dev/null || \\
    pip install --no-cache-dir . 2>/dev/null || \\
    echo "No dependencies to install"

# Copy application code
COPY . .

`;
  }
  out += resourceComments(m);
  out += `# Entrypoint
CMD ${formatCommand(m.spec.command)}
`;
  return out;
}

function generateGoDockerfile(m: Manifest, runtime: string): string {
  const goVersion = versionFrom(runtime, '1.22');
  let out = `# Auto-generated Dockerfile for ${m.metadata.name}
# Runtime: Go ${goVersion}

# Build stage
FROM golang:${goVersion}-alpine AS builder

WORKDIR /app

# Copy dependency files first for caching
COPY go.mod go.sum* ./
RUN go mod download

# Copy source code
COPY . .

# Build binary
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /app/server .

# Runtime stage
FROM alpine:latest

# Add ca-certificates for HTTPS
RUN apk --no-cache add ca-certificates

WORKDIR /app

# Copy binary from builder
COPY --from=builder /app/server .

`;
  out += resourceComments(m);
  out += `# Entrypoint
CMD ["./server"]
`;
  return out;
}

function generateNodeDockerfile(m: Manifest, runtime: string): string {
  const nodeVersion = versionFrom(runtime, '20');
  let out = `# Auto-generated Dockerfile for ${m.metadata.name}
# Runtime: Node.js ${nodeVersion}

FROM node:${nodeVersion}-alpine

WORKDIR /app

# Copy dependency files first for caching
COPY package*.json ./

# Install dependencies
RUN npm ci --only=production

# Copy application code
COPY . .

`;
  out += resourceComments(m);
  out += `# Entrypoint
CMD ${formatCommand(m.spec.command)}
`;
  return out;
}

/** Formats a command as a JSON-array string (no escaping, exactly like the Go helper). */
export function formatCommand(cmd: string[]): string {
  if (cmd.length === 0) return '["node", "index.js"]';
  return '[' + cmd.map((part) => `"${part}"`).join(', ') + ']';
}

export interface RuntimeInfo {
  name: string;
  baseImage: string;
  defaultFiles: string[];
  buildCommand: string;
  startCommand: string[];
}

export function supportedRuntimes(): RuntimeInfo[] {
  return [
    { name: 'python', baseImage: 'python:3.12-slim', defaultFiles: ['main.py', 'pyproject.toml'], buildCommand: '', startCommand: ['python', 'main.py'] },
    {
      name: 'go',
      baseImage: 'golang:1.22-alpine',
      defaultFiles: ['main.go', 'go.mod'],
      buildCommand: 'go build -o server .',
      startCommand: ['./server'],
    },
    { name: 'node', baseImage: 'node:20-alpine', defaultFiles: ['index.js', 'package.json'], buildCommand: '', startCommand: ['node', 'index.js'] },
  ];
}
