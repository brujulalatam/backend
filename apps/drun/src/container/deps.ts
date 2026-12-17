import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { errorMessage, wrapError } from '@/common/errors';
import { glob, hasGlobMeta } from '@/common/path-match';
import { ExecHandler, type ExecClient, type ExecOptions } from '@/container/exec';

type DepsConfigFields = Pick<DepsConfig, 'command' | 'triggers' | 'workingDir'>;

/** A dependency install command and the files whose changes trigger it. */
export class DepsConfig {
  command = '';
  triggers: string[] = [];
  workingDir = '';

  constructor(init: Partial<DepsConfigFields> = {}) {
    Object.assign(this, init);
  }

  copy(): DepsConfig {
    return new DepsConfig({ command: this.command, triggers: [...this.triggers], workingDir: this.workingDir });
  }
}

export function validateDepsConfig(cfg: DepsConfig | null | undefined): void {
  if (!cfg) {
    throw new Error('deps config is nil');
  }
  if (cfg.command === '') {
    throw new Error('deps command is empty');
  }
}

/** Last synced trigger hash per container, persisted as `{"hashes": {...}}`. */
export class DepsState {
  hashes = new Map<string, string>();

  getHash(containerId: string): { hash: string; ok: boolean } {
    const hash = this.hashes.get(containerId);
    return hash === undefined ? { hash: '', ok: false } : { hash, ok: true };
  }

  setHash(containerId: string, hash: string): void {
    this.hashes.set(containerId, hash);
  }

  toJSON(): { hashes: Record<string, string> } {
    return { hashes: Object.fromEntries(this.hashes) };
  }

  save(path: string): void {
    const data = JSON.stringify(this, null, 2);
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch (err) {
      throw wrapError('failed to create state directory', err);
    }
    try {
      writeFileSync(path, data, { mode: 0o644 });
    } catch (err) {
      throw wrapError('failed to write deps state', err);
    }
  }
}

/** Go `NewDepsState()`. */
export function newDepsState(): DepsState {
  return new DepsState();
}

/** Loads the deps state; a missing file gives an empty state. */
export function loadDepsState(path: string): DepsState {
  let data: string;
  try {
    data = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return new DepsState();
    }
    throw wrapError('failed to read deps state', err);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (err) {
    throw wrapError('failed to unmarshal deps state', err);
  }

  const state = new DepsState();
  const hashes = (parsed as { hashes?: unknown } | null)?.hashes;
  if (hashes && typeof hashes === 'object' && !Array.isArray(hashes)) {
    for (const [id, hash] of Object.entries(hashes)) {
      if (typeof hash === 'string') {
        state.hashes.set(id, hash);
      }
    }
  }
  return state;
}

/** Result of `DepsManager.sync`. */
export interface DepsSyncResult {
  success: boolean;
  exitCode?: number;
  output?: string;
  error?: string;
  newHash?: string;
}

function expandGlob(dir: string, pattern: string): string[] {
  const fullPath = join(dir, pattern);
  if (hasGlobMeta(pattern)) {
    return glob(fullPath);
  }
  try {
    statSync(fullPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  return [fullPath];
}

/** Runs a project's dependency command only when its trigger files changed. */
export class DepsManager {
  /** Current hashes (exposed for tests, like the Go in-package field). */
  state = new DepsState();

  constructor(private readonly client: ExecClient | null | undefined) {}

  /** SHA-256 (hex) over the trigger files (sorted, globs expanded) and the command. */
  computeHash(projectDir: string, cfg: DepsConfig): string {
    const hash = createHash('sha256');

    for (const pattern of [...cfg.triggers].sort()) {
      let matches: string[];
      try {
        matches = expandGlob(projectDir, pattern);
      } catch (err) {
        throw wrapError(`failed to expand pattern ${pattern}`, err);
      }

      for (const match of [...matches].sort()) {
        let content: Buffer;
        try {
          content = readFileSync(match);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            continue;
          }
          throw wrapError(`failed to read ${match}`, err);
        }
        hash.update(match);
        hash.update(content);
      }
    }

    hash.update(cfg.command);
    return hash.digest('hex');
  }

  needsSync(containerId: string, projectDir: string, cfg: DepsConfig, _signal?: AbortSignal): boolean {
    const currentHash = this.computeHash(projectDir, cfg);
    const previous = this.state.getHash(containerId);
    if (!previous.ok) {
      return true;
    }
    return currentHash !== previous.hash;
  }

  async sync(containerId: string, projectDir: string, cfg: DepsConfig, signal?: AbortSignal): Promise<DepsSyncResult> {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    validateDepsConfig(cfg);

    let hash: string;
    try {
      hash = this.computeHash(projectDir, cfg);
    } catch (err) {
      throw wrapError('failed to compute hash', err);
    }

    const previous = this.state.getHash(containerId);
    if (previous.ok && previous.hash === hash) {
      return { success: true, output: 'dependencies unchanged, skipping sync', newHash: hash };
    }

    const opts: ExecOptions = {};
    if (cfg.workingDir !== '') {
      opts.workingDir = cfg.workingDir;
    }

    let result;
    try {
      result = await new ExecHandler(this.client).exec(containerId, ['/bin/sh', '-c', cfg.command], opts, signal);
    } catch (err) {
      return { success: false, error: errorMessage(err) };
    }

    const syncResult: DepsSyncResult = {
      success: result.exitCode === 0,
      exitCode: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
      newHash: hash,
    };

    if (result.exitCode !== 0) {
      syncResult.error = result.stderr.toString();
    } else {
      this.state.setHash(containerId, hash);
    }
    return syncResult;
  }

  updateHash(containerId: string, projectDir: string, cfg: DepsConfig): void {
    this.state.setHash(containerId, this.computeHash(projectDir, cfg));
  }

  clearHash(containerId: string): void {
    this.state.hashes.delete(containerId);
  }

  loadState(path: string): void {
    this.state = loadDepsState(path);
  }

  saveState(path: string): void {
    this.state.save(path);
  }
}
