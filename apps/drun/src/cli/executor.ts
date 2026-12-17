import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { wrapError } from '@/common/errors';
import { atoi } from '@/common/format';
import type { Writer } from '@/common/writer';
import { discard } from '@/common/writer';
import type { Config } from '@/config/config';
import { ExecHandler, type ExecOptions } from '@/container/exec';
import { Lifecycle } from '@/container/lifecycle';
import type { RuntimeClient } from '@/runtime/client';
import { copyStream, type ContainerConfig, type DockerClient, type HostConfig } from '@/runtime/docker-client';

const stdout: Writer = process.stdout;
const stderr: Writer = process.stderr;

function out(text: string): void {
  process.stdout.write(text);
}

/**
 * Runs the project's container (Go `cli.Executor`): pulls the image, finds or creates the
 * `drun-<project>[-<branch>]` container, runs setup and executes commands and scripts in it.
 */
export class Executor {
  private readonly client: DockerClient;
  private readonly lifecycle: Lifecycle;
  readonly exec: ExecHandler;

  constructor(
    readonly rtClient: RuntimeClient,
    readonly config: Config,
    readonly quiet: boolean,
  ) {
    this.client = rtClient.client;
    this.lifecycle = new Lifecycle(rtClient.client);
    this.exec = new ExecHandler(rtClient.client);
  }

  /** Pulls the configured image unless it exists locally (the pull stream is printed raw). */
  async ensureImage(signal?: AbortSignal): Promise<void> {
    const imageName = this.config.image;
    if (imageName === '') {
      throw new Error('no image specified in config');
    }

    let images;
    try {
      images = await this.client.imageList({ filters: { reference: [imageName] } }, signal);
    } catch (err) {
      throw wrapError('failed to list images', err);
    }

    if (images.length > 0) {
      if (!this.quiet) {
        out(`Image ${imageName} found locally\n`);
      }
      return;
    }

    if (!this.quiet) {
      out(`Pulling image ${imageName}...\n`);
    }

    let reader;
    try {
      reader = await this.client.imagePull(imageName, signal);
    } catch (err) {
      throw wrapError('failed to pull image', err);
    }
    // Go copies the stream and ignores copy errors.
    await copyStream(reader, this.quiet ? discard : stdout).catch(() => 0);
  }

  /** `drun-<dir>` or, with branch isolation in a git repository, `drun-<dir>-<branch>`. */
  containerName(): string {
    const cwd = process.cwd();
    const name = basename(cwd).replaceAll(' ', '-').toLowerCase();

    if (this.config.isolation?.mode === 'branch') {
      let branch = this.getCurrentBranch(cwd);
      if (branch !== '') {
        branch = branch.replaceAll('/', '-').replaceAll(' ', '-').toLowerCase();
        return `drun-${name}-${branch}`;
      }
    }
    return `drun-${name}`;
  }

  /** The current git branch from `.git/HEAD`, a short hash when detached, or `''`. */
  getCurrentBranch(dir: string): string {
    let data: string;
    try {
      data = readFileSync(join(dir, '.git', 'HEAD'), 'utf8');
    } catch {
      return '';
    }
    const head = data.trim();
    if (head.startsWith('ref: refs/heads/')) {
      return head.slice('ref: refs/heads/'.length);
    }
    if (head.length >= 8) {
      return head.slice(0, 8);
    }
    return '';
  }

  /** The project container's ID, starting it when stopped or creating it when missing. */
  async getOrCreateContainer(signal?: AbortSignal): Promise<string> {
    const name = this.containerName();

    let containers;
    try {
      containers = await this.client.containerList({ all: true, filters: { name: [name] } }, signal);
    } catch (err) {
      throw wrapError('failed to list containers', err);
    }

    const existing = containers[0];
    if (existing) {
      if (existing.State !== 'running') {
        if (!this.quiet) {
          out(`Starting existing container ${name}...\n`);
        }
        try {
          await this.lifecycle.start(existing.Id, signal);
        } catch (err) {
          throw wrapError('failed to start container', err);
        }
      }
      return existing.Id;
    }

    if (!this.quiet) {
      out(`Creating container ${name}...\n`);
    }

    const cwd = process.cwd();
    for (const mount of this.config.mounts) {
      const src = mount.source;
      if (src === '.') {
        mount.source = cwd;
      } else if (src.startsWith('~')) {
        mount.source = join(homedir(), src.slice(1));
      } else if (!isAbsolute(src)) {
        mount.source = join(cwd, src);
      }
    }

    let containerId: string;
    try {
      containerId = await this.createContainer(name, signal);
    } catch (err) {
      throw wrapError('failed to create container', err);
    }

    try {
      await this.lifecycle.start(containerId, signal);
    } catch (err) {
      throw wrapError('failed to start container', err);
    }
    return containerId;
  }

  private async createContainer(name: string, signal?: AbortSignal): Promise<string> {
    const cfg = this.config;

    const containerCfg: ContainerConfig = {
      Image: cfg.image,
      WorkingDir: cfg.workdir,
      Env: cfg.env,
      Cmd: ['sleep', 'infinity'],
      Labels: { 'drun.managed': 'true' },
      Tty: false,
      OpenStdin: false,
    };
    const hostCfg: HostConfig = { AutoRemove: false };

    if (cfg.mounts.length > 0) {
      hostCfg.Binds = cfg.mounts.map((m) => `${m.source}:${m.target}${m.readOnly ? ':ro' : ''}`);
    }

    if (cfg.ports.length > 0) {
      const exposedPorts: Record<string, Record<string, never>> = {};
      const portBindings: Record<string, Array<{ HostPort: string }>> = {};
      for (const p of cfg.ports) {
        let port: number;
        try {
          port = atoi(p);
        } catch {
          // A "host:container" mapping; other forms are skipped like in Go.
          const parts = p.split(':');
          if (parts.length === 2) {
            const natPort = `${parts[1]}/tcp`;
            exposedPorts[natPort] = {};
            portBindings[natPort] = [{ HostPort: parts[0] as string }];
          }
          continue;
        }
        const natPort = `${port}/tcp`;
        exposedPorts[natPort] = {};
        portBindings[natPort] = [{ HostPort: String(port) }];
      }
      containerCfg.ExposedPorts = exposedPorts;
      hostCfg.PortBindings = portBindings;
    }

    try {
      const resp = await this.client.containerCreate(containerCfg, hostCfg, undefined, name, signal);
      return resp.id;
    } catch (err) {
      throw wrapError('failed to create container', err);
    }
  }

  private execOptions(extra: Partial<ExecOptions> = {}): ExecOptions {
    return { workingDir: this.config.workdir, stdout, stderr, ...extra };
  }

  /** Installs `setup.packages`, then runs `setup.run` and `setup.deps.command`. */
  async runSetup(containerId: string, signal?: AbortSignal): Promise<void> {
    const setup = this.config.setup;
    if (!setup) {
      return;
    }

    if (setup.packages.length > 0) {
      if (!this.quiet) {
        out('Installing packages...\n');
      }
      const pmCmd = await this.detectPackageManager(containerId, signal);
      const installCmd = `${pmCmd} ${setup.packages.join(' ')}`;
      let result;
      try {
        result = await this.exec.exec(containerId, ['/bin/sh', '-c', installCmd], this.execOptions(), signal);
      } catch (err) {
        throw wrapError('failed to install packages', err);
      }
      if (result.exitCode !== 0) {
        throw new Error(`package installation failed with exit code ${result.exitCode}`);
      }
    }

    for (const cmd of setup.run) {
      if (!this.quiet) {
        out(`Running: ${cmd}\n`);
      }
      let result;
      try {
        result = await this.exec.exec(containerId, ['/bin/sh', '-c', cmd], this.execOptions(), signal);
      } catch (err) {
        throw wrapError('setup command failed', err);
      }
      if (result.exitCode !== 0) {
        throw new Error(`setup command failed with exit code ${result.exitCode}`);
      }
    }

    if (setup.deps && setup.deps.command !== '') {
      if (!this.quiet) {
        out(`Running deps: ${setup.deps.command}\n`);
      }
      let result;
      try {
        result = await this.exec.exec(containerId, ['/bin/sh', '-c', setup.deps.command], this.execOptions(), signal);
      } catch (err) {
        throw wrapError('deps command failed', err);
      }
      if (result.exitCode !== 0) {
        throw new Error(`deps command failed with exit code ${result.exitCode}`);
      }
    }
  }

  private async detectPackageManager(containerId: string, signal?: AbortSignal): Promise<string> {
    const checks: Array<{ cmd: string; check: string }> = [
      { cmd: 'apt-get update && apt-get install -y', check: 'which apt-get' },
      { cmd: 'apk add --no-cache', check: 'which apk' },
      { cmd: 'dnf install -y', check: 'which dnf' },
      { cmd: 'yum install -y', check: 'which yum' },
    ];
    for (const check of checks) {
      try {
        const result = await this.exec.exec(containerId, ['/bin/sh', '-c', check.check], undefined, signal);
        if (result.exitCode === 0) {
          return check.cmd;
        }
      } catch {
        // Try the next package manager.
      }
    }
    return 'apt-get update && apt-get install -y';
  }

  /** Runs a command and returns its exit code (always 0 for interactive sessions, like Go). */
  async run(containerId: string, cmd: string[], interactive: boolean, signal?: AbortSignal): Promise<number> {
    const opts: ExecOptions = { workingDir: this.config.workdir, env: this.config.env };

    if (interactive) {
      opts.tty = true;
      opts.stdin = process.stdin;
      opts.stdout = stdout;
      opts.stderr = stderr;
      await this.exec.execInteractive(containerId, cmd, opts, signal);
      return 0;
    }

    opts.stdout = stdout;
    opts.stderr = stderr;
    const result = await this.exec.exec(containerId, cmd, opts, signal);
    return result.exitCode;
  }

  /** Runs a script (composite scripts run their children in order and stop at the first failure). */
  async runScript(containerId: string, scriptName: string, args: string[], signal?: AbortSignal): Promise<number> {
    const script = Object.prototype.hasOwnProperty.call(this.config.scripts, scriptName)
      ? this.config.scripts[scriptName]
      : undefined;
    if (!script) {
      throw new Error(`script not found: ${scriptName}`);
    }

    if (script.composite.length > 0) {
      for (const sub of script.composite) {
        const exitCode = await this.runScript(containerId, sub, [], signal);
        if (exitCode !== 0) {
          return exitCode;
        }
      }
      return 0;
    }

    let cmd = script.command;
    if (args.length > 0) {
      cmd = `${cmd} ${args.join(' ')}`;
    }

    if (!this.quiet) {
      out(`Running script '${scriptName}': ${cmd}\n`);
    }

    const env = [...script.env, ...this.config.env];
    const result = await this.exec.exec(containerId, ['/bin/sh', '-c', cmd], this.execOptions({ env }), signal);
    return result.exitCode;
  }

  stopContainer(containerId: string, signal?: AbortSignal): Promise<void> {
    return this.lifecycle.stop(containerId, 10, signal);
  }

  removeContainer(containerId: string, signal?: AbortSignal): Promise<void> {
    return this.lifecycle.remove(containerId, true, signal);
  }
}
