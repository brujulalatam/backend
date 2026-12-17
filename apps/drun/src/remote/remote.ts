import { spawn } from 'node:child_process';
import { type Dirent, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage, wrapError } from '@/common/errors';

/** The JSON stored for a remote in `~/.drun/remotes/<name>.json`. */
interface RemoteConfigJson {
  name: string;
  host: string;
  user: string;
  port: number;
  key_path?: string;
  docker_host?: string;
}

/** A remote Docker host reached over SSH (`remote.RemoteConfig`). */
export class RemoteConfig {
  name = '';
  host = '';
  user = '';
  port = 0;
  keyPath = '';
  dockerHost = '';

  constructor(init: Partial<Pick<RemoteConfig, 'name' | 'host' | 'user' | 'port' | 'keyPath' | 'dockerHost'>> = {}) {
    Object.assign(this, init);
  }

  /** Parses the stored JSON (missing fields keep their zero values, like `json.Unmarshal`). */
  static fromJSON(value: unknown): RemoteConfig {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('json: cannot unmarshal non-object into Go value of type remote.RemoteConfig');
    }
    const raw = value as Partial<Record<keyof RemoteConfigJson, unknown>>;
    const str = (field: keyof RemoteConfigJson): string => {
      const v = raw[field];
      if (v === undefined || v === null) {
        return '';
      }
      if (typeof v !== 'string') {
        throw new Error(`json: cannot unmarshal ${typeof v} into Go struct field RemoteConfig.${field} of type string`);
      }
      return v;
    };
    const port = raw.port;
    if (port !== undefined && port !== null && (typeof port !== 'number' || !Number.isInteger(port))) {
      throw new Error(`json: cannot unmarshal ${typeof port} into Go struct field RemoteConfig.port of type int`);
    }
    return new RemoteConfig({
      name: str('name'),
      host: str('host'),
      user: str('user'),
      port: typeof port === 'number' ? port : 0,
      keyPath: str('key_path'),
      dockerHost: str('docker_host'),
    });
  }

  /** Go JSON field names; empty `key_path`/`docker_host` are omitted. */
  toJSON(): RemoteConfigJson {
    const json: RemoteConfigJson = { name: this.name, host: this.host, user: this.user, port: this.port };
    if (this.keyPath !== '') {
      json.key_path = this.keyPath;
    }
    if (this.dockerHost !== '') {
      json.docker_host = this.dockerHost;
    }
    return json;
  }

  /** `user@host:port` (port 22 when unset). */
  address(): string {
    const port = this.port === 0 ? 22 : this.port;
    return `${this.user}@${this.host}:${port}`;
  }

  /** `user@host`. */
  sshTarget(): string {
    return `${this.user}@${this.host}`;
  }

  validate(): void {
    if (this.name === '') {
      throw new Error('remote name is required');
    }
    if (this.host === '') {
      throw new Error('remote host is required');
    }
    if (this.user === '') {
      throw new Error('remote user is required');
    }
  }
}

/** Remote configs stored as one JSON file per remote. */
export class RemoteStore {
  constructor(readonly dir: string) {}

  add(config: RemoteConfig): void {
    config.validate();
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o755 });
    } catch (err) {
      throw wrapError('failed to create store directory', err);
    }
    const data = JSON.stringify(config.toJSON(), null, 2);
    try {
      writeFileSync(join(this.dir, `${config.name}.json`), data, { mode: 0o644 });
    } catch (err) {
      throw wrapError('failed to write config', err);
    }
  }

  get(name: string): RemoteConfig {
    let data: string;
    try {
      data = readFileSync(join(this.dir, `${name}.json`), 'utf8');
    } catch {
      throw new Error(`remote not found: ${name}`);
    }
    try {
      return RemoteConfig.fromJSON(JSON.parse(data));
    } catch (err) {
      throw wrapError('failed to parse config', err);
    }
  }

  /** All stored remotes, in file name order; unreadable files are skipped. */
  list(): RemoteConfig[] {
    let entries: Dirent[];
    try {
      entries = readdirSync(this.dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw wrapError('failed to read store', err);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const configs: RemoteConfig[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() || !entry.name.endsWith('.json')) {
        continue;
      }
      try {
        configs.push(this.get(entry.name.slice(0, -'.json'.length)));
      } catch {
        continue;
      }
    }
    return configs;
  }

  remove(name: string): void {
    try {
      rmSync(join(this.dir, `${name}.json`));
    } catch (err) {
      throw wrapError('failed to remove remote', err);
    }
  }
}

export interface SyncOptions {
  exclude?: string[];
  delete?: boolean;
  dryRun?: boolean;
}

export interface SyncStatus {
  inSync: boolean;
  localChanges: number;
  remoteChanges: number;
  lastSync: string;
}

export interface ConnectionState {
  connected: boolean;
  remoteName: string;
  error: string;
}

/** Output and exit status of a finished child process. */
interface ProcessResult {
  code: number;
  output: string;
}

/** Go's `exec.Cmd` errors: missing binary and non-zero exit. */
function execError(binary: string, err: unknown): Error {
  if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
    return new Error(`exec: "${binary}": executable file not found in $PATH`, { cause: err });
  }
  return err instanceof Error ? err : new Error(errorMessage(err));
}

/** `cmd.CombinedOutput()`: resolves with stdout+stderr and the exit code. */
function combinedOutput(binary: string, args: string[]): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', (err) => reject(execError(binary, err)));
    child.on('close', (code, signal) =>
      resolve({ code: code ?? (signal ? -1 : 0), output: Buffer.concat(chunks).toString('utf8') }),
    );
  });
}

/** `cmd.Run()` with stdout/stderr inherited; rejects with `exit status N` on failure. */
function runInherited(binary: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
    child.on('error', (err) => reject(execError(binary, err)));
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
      } else if (signal) {
        reject(new Error(`signal: ${signal}`));
      } else {
        reject(new Error(`exit status ${code ?? -1}`));
      }
    });
  });
}

/** Copies a local directory to a remote with rsync over SSH. */
export class Syncer {
  constructor(readonly config: RemoteConfig) {}

  /** The rsync arguments `sync` uses (exposed for tests and dry runs). */
  rsyncArgs(localPathInput: string, remotePath: string, opts?: SyncOptions | null): string[] {
    const options = opts ?? {};
    const args = ['-avz', '--progress', '-e', this.sshCommand()];
    if (options.delete) {
      args.push('--delete');
    }
    for (const pattern of options.exclude ?? []) {
      args.push('--exclude', pattern);
    }
    if (options.dryRun) {
      args.push('--dry-run');
    }
    const localPath = localPathInput.endsWith('/') ? localPathInput : `${localPathInput}/`;
    args.push(localPath, `${this.config.sshTarget()}:${remotePath}`);
    return args;
  }

  sync(localPath: string, remotePath: string, opts?: SyncOptions | null): Promise<void> {
    return runInherited('rsync', this.rsyncArgs(localPath, remotePath, opts));
  }

  /** The `-e` value rsync uses to reach the remote. */
  sshCommand(): string {
    const port = this.config.port === 0 ? 22 : this.config.port;
    let cmd = `ssh -p ${port}`;
    if (this.config.keyPath !== '') {
      cmd += ` -i ${this.config.keyPath}`;
    }
    cmd += ' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null';
    return cmd;
  }
}

/** Runs SSH commands against remotes. */
export class RemoteManager {
  store?: RemoteStore;
  current: ConnectionState = { connected: false, remoteName: '', error: '' };

  /** The ssh arguments for `command` (exposed for tests). */
  sshArgs(config: RemoteConfig, command: string, connectTimeout = false): string[] {
    const args: string[] = [];
    if (connectTimeout) {
      args.push('-o', 'ConnectTimeout=5');
    }
    args.push('-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null');
    if (config.port !== 0) {
      args.push('-p', String(config.port));
    }
    if (config.keyPath !== '') {
      args.push('-i', config.keyPath);
    }
    args.push(config.sshTarget(), command);
    return args;
  }

  /** Runs `echo ok` over SSH; throws `connection failed: <output>` on failure. */
  async testConnection(config: RemoteConfig): Promise<void> {
    let result: ProcessResult;
    try {
      result = await combinedOutput('ssh', this.sshArgs(config, 'echo ok', true));
    } catch (err) {
      throw new Error(`connection failed: ${errorMessage(err)}`, { cause: err });
    }
    if (result.code !== 0) {
      throw new Error(`connection failed: ${result.output.trim()}`);
    }
  }

  getDockerHost(config: RemoteConfig): string {
    if (config.dockerHost !== '') {
      return config.dockerHost;
    }
    return `ssh://${config.sshTarget()}`;
  }

  /** Runs a command over SSH and returns its trimmed combined output. */
  async runRemoteCommand(config: RemoteConfig, command: string): Promise<string> {
    let result: ProcessResult;
    try {
      result = await combinedOutput('ssh', this.sshArgs(config, command));
    } catch (err) {
      throw new Error(`command failed: ${errorMessage(err)}`, { cause: err });
    }
    if (result.code !== 0) {
      throw new Error(`command failed: ${result.output.trim()}`);
    }
    return result.output.trim();
  }
}
