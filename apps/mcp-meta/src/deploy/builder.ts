import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { discardLogger, type Logger } from '@/common/logger';
import type { PodSpec } from '@/registry/manifest';

/** The Docker-compatible CLI used for image builds (Go linked drun / called `docker` directly). */
export function containerBin(): string {
  return process.env.MCP_META_CONTAINER_BIN || 'docker';
}

/** Outcome of a build (Go: deploy.BuildResult). */
export interface BuildResult {
  imageTag: string;
  /** The generated Dockerfile content. */
  dockerfile: string;
  buildLog: string;
}

/** Thrown when the image build fails; carries the partial result like Go's (result, err) pair. */
export class BuildError extends Error {
  constructor(
    message: string,
    readonly result: BuildResult,
  ) {
    super(message);
  }
}

export interface CommandResult {
  /** stdout and stderr interleaved in arrival order (Go: CombinedOutput). */
  output: string;
  /** Go's exec error text ("exit status 1", `exec: "x": executable file not found in $PATH`), undefined on success. */
  error?: string;
}

export type CommandRunner = (bin: string, args: string[]) => Promise<CommandResult>;

/** Runs a command and collects its combined output, with Go's exec error wording. */
export const runCombined: CommandRunner = (bin, args) =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      finish({ output: '', error: (err as Error).message });
      return;
    }
    child.stdout?.on('data', (c: Buffer) => chunks.push(c));
    child.stderr?.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', (err: NodeJS.ErrnoException) => {
      const output = Buffer.concat(chunks).toString('utf8');
      if (err.code === 'ENOENT') finish({ output, error: `exec: ${JSON.stringify(bin)}: executable file not found in $PATH` });
      else finish({ output, error: err.message });
    });
    child.on('close', (code, signal) => {
      const output = Buffer.concat(chunks).toString('utf8');
      if (signal) finish({ output, error: `signal: ${signal === 'SIGKILL' ? 'killed' : signal === 'SIGTERM' ? 'terminated' : signal}` });
      else if (code !== 0) finish({ output, error: `exit status ${code}` });
      else finish({ output });
    });
  });

/** ENV lines; Go ranges over a map (random order), the port sorts the keys so builds are reproducible. */
function envLines(spec: PodSpec): string {
  return Object.keys(spec.env ?? {})
    .sort()
    .map((k) => `ENV ${k}=${spec.env[k]}\n`)
    .join('');
}

const SLEEP_CMD = 'CMD ["sleep", "infinity"]\n';

/** The Dockerfile written as Dockerfile.mcp-meta for a language ("" for custom). */
export function generateDockerfile(spec: PodSpec): string {
  switch (spec.language) {
    case 'python':
      return (
        'FROM python:3.13-slim\n' +
        'WORKDIR /app\n' +
        'COPY requirements.txt* ./\n' +
        'RUN pip install --no-cache-dir -r requirements.txt 2>/dev/null || true\n' +
        'COPY pyproject.toml* ./\n' +
        'RUN pip install --no-cache-dir . 2>/dev/null || true\n' +
        'COPY . .\n' +
        envLines(spec) +
        SLEEP_CMD
      );
    case 'go':
      return (
        'FROM golang:1.25 AS builder\n' +
        'WORKDIR /app\n' +
        'COPY go.mod go.sum* ./\n' +
        'RUN go mod download 2>/dev/null || true\n' +
        'COPY . .\n' +
        'RUN CGO_ENABLED=0 go build -o agent .\n' +
        '\n' +
        'FROM alpine:latest\n' +
        'WORKDIR /app\n' +
        'COPY --from=builder /app/agent .\n' +
        envLines(spec) +
        SLEEP_CMD
      );
    case 'node':
      return (
        'FROM node:22-slim\n' +
        'WORKDIR /app\n' +
        'COPY package*.json ./\n' +
        'RUN npm install --production 2>/dev/null || true\n' +
        'COPY . .\n' +
        envLines(spec) +
        SLEEP_CMD
      );
    case 'rust':
      return (
        'FROM rust:1.85-slim AS builder\n' +
        'WORKDIR /app\n' +
        'COPY Cargo.toml Cargo.lock* ./\n' +
        'COPY src/ src/\n' +
        'RUN cargo build --release\n' +
        '\n' +
        'FROM debian:bookworm-slim\n' +
        'WORKDIR /app\n' +
        'COPY --from=builder /app/target/release/agent .\n' +
        envLines(spec) +
        SLEEP_CMD
      );
    default:
      return '';
  }
}

/** Builds container images from agent source + manifest (Go: deploy.Builder). */
export class Builder {
  constructor(
    private readonly logger: Logger = discardLogger(),
    private readonly run: CommandRunner = runCombined,
    private readonly bin: () => string = containerBin,
  ) {}

  /** Writes Dockerfile.mcp-meta and runs `<bin> build`; Python sources also get a local .venv. */
  async build(sourceDir: string, spec: PodSpec, imageTag: string): Promise<BuildResult> {
    const dockerfile = generateDockerfile(spec);
    const dockerfilePath = path.join(sourceDir, 'Dockerfile.mcp-meta');
    try {
      writeFileSync(dockerfilePath, dockerfile, { mode: 0o644 });
    } catch (err) {
      throw new Error(`write dockerfile: ${(err as Error).message}`, { cause: err });
    }
    this.logger.info('building container image', { image: imageTag, language: spec.language ?? '', source: sourceDir });

    const { output, error } = await this.run(this.bin(), ['build', '-t', imageTag, '-f', dockerfilePath, sourceDir]);
    let buildLog = output;
    if (error !== undefined) {
      throw new BuildError(`docker build failed: ${error}\n${buildLog}`, { imageTag: '', dockerfile, buildLog });
    }
    this.logger.info('docker build complete', { image: imageTag });

    if (spec.language === 'python') {
      this.logger.info('creating local venv', { source: sourceDir });
      const venv = await this.createPythonVenv(sourceDir);
      buildLog += '\n--- venv ---\n' + venv.output;
      if (venv.error) this.logger.warn('venv creation failed (will use system python)', { error: venv.error });
    }
    return { imageTag, dockerfile, buildLog };
  }

  private async createPythonVenv(sourceDir: string): Promise<{ output: string; error?: string }> {
    const venv = await this.run('python3', ['-m', 'venv', path.join(sourceDir, '.venv')]);
    if (venv.error !== undefined) return { output: venv.output, error: `create venv: ${venv.error}` };
    let output = venv.output;
    const reqPath = path.join(sourceDir, 'requirements.txt');
    if (existsSync(reqPath)) {
      const pip = path.join(sourceDir, '.venv', 'bin', 'pip');
      const install = await this.run(pip, ['install', '--no-cache-dir', '-r', reqPath]);
      output += install.output;
      if (install.error !== undefined) return { output, error: `pip install: ${install.error}` };
    }
    return { output };
  }
}
