import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { sha256Hex } from '@/common/format';
import { parseGoTime, zeroTime } from '@/common/go-time';
import type { Config } from '@/config/config';
import type { DockerClient } from '@/runtime/docker-client';

/** Lifecycle status of a pooled container (Go `container.ContainerStatus`). */
export const ContainerStatus = {
  Created: 0,
  Running: 1,
  Stopped: 2,
  Paused: 3,
  Dead: 4,
} as const;
export type ContainerStatus = (typeof ContainerStatus)[keyof typeof ContainerStatus];

/** Go `ContainerStatus.String()`. */
export function containerStatusString(status: ContainerStatus): string {
  switch (status) {
    case ContainerStatus.Created:
      return 'created';
    case ContainerStatus.Running:
      return 'running';
    case ContainerStatus.Stopped:
      return 'stopped';
    case ContainerStatus.Paused:
      return 'paused';
    case ContainerStatus.Dead:
      return 'dead';
    default:
      return 'unknown';
  }
}

type PoolEntryFields = Pick<
  PoolEntry,
  'containerId' | 'key' | 'imageId' | 'status' | 'createdAt' | 'lastUsed' | 'projectDir' | 'branch'
>;

interface PoolEntryJson {
  container_id?: string;
  key?: string;
  image_id?: string;
  status?: number;
  created_at?: string;
  last_used?: string;
  project_dir?: string;
  branch?: string;
}

/** A container tracked by the pool, keyed by project and branch. */
export class PoolEntry {
  containerId = '';
  key = '';
  imageId = '';
  status: ContainerStatus = ContainerStatus.Created;
  createdAt: Date = zeroTime();
  lastUsed: Date = zeroTime();
  projectDir = '';
  branch = '';

  constructor(init: Partial<PoolEntryFields> = {}) {
    Object.assign(this, init);
  }

  isRunning(): boolean {
    return this.status === ContainerStatus.Running;
  }

  toJSON(): PoolEntryJson {
    return {
      container_id: this.containerId,
      key: this.key,
      image_id: this.imageId,
      status: this.status,
      created_at: this.createdAt.toISOString(),
      last_used: this.lastUsed.toISOString(),
      project_dir: this.projectDir,
      branch: this.branch,
    };
  }

  static fromJSON(json: PoolEntryJson): PoolEntry {
    return new PoolEntry({
      containerId: json.container_id ?? '',
      key: json.key ?? '',
      imageId: json.image_id ?? '',
      status: (json.status ?? ContainerStatus.Created) as ContainerStatus,
      createdAt: parseGoTime(json.created_at),
      lastUsed: parseGoTime(json.last_used),
      projectDir: json.project_dir ?? '',
      branch: json.branch ?? '',
    });
  }
}

/** Containers reused across runs, persisted at `~/.drun/pool.json` (or `<stateDir>/pool.json`). */
export class Pool {
  private entries = new Map<string, PoolEntry>();
  private stateDir = '';

  constructor(private readonly client?: DockerClient | null) {}

  setStateDir(dir: string): void {
    this.stateDir = dir;
  }

  private statePath(): string {
    if (this.stateDir === '') {
      return join(homedir(), '.drun', 'pool.json');
    }
    return join(this.stateDir, 'pool.json');
  }

  /** `drun-` + hash of project dir and branch (20 characters in total). */
  generateKey(cfg: Config, branch: string): string {
    return `drun-${sha256Hex(cfg.projectDir, branch)}`.slice(0, 20);
  }

  generateLabels(cfg: Config, branch: string): Record<string, string> {
    return {
      'drun.managed': 'true',
      'drun.project': sha256Hex(cfg.projectDir).slice(0, 12),
      'drun.branch': branch,
    };
  }

  add(entry: PoolEntry): void {
    this.entries.set(entry.key, entry);
  }

  get(key: string): PoolEntry | undefined {
    return this.entries.get(key);
  }

  getByContainerId(containerId: string): PoolEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.containerId === containerId) {
        return entry;
      }
    }
    return undefined;
  }

  remove(key: string): void {
    this.entries.delete(key);
  }

  updateStatus(key: string, status: ContainerStatus): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.status = status;
    }
  }

  list(): PoolEntry[] {
    return [...this.entries.values()];
  }

  listRunning(): PoolEntry[] {
    return this.list().filter((entry) => entry.isRunning());
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries = new Map();
  }

  save(_signal?: AbortSignal): void {
    const data = JSON.stringify(this.list(), null, 2);
    mkdirSync(dirname(this.statePath()), { recursive: true });
    writeFileSync(this.statePath(), data, { mode: 0o644 });
  }

  load(_signal?: AbortSignal): void {
    let data: string;
    try {
      data = readFileSync(this.statePath(), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw err;
    }
    const parsed: unknown = JSON.parse(data);
    if (parsed === null) {
      return;
    }
    if (!Array.isArray(parsed)) {
      throw new Error('json: cannot unmarshal object into Go value of type []*container.PoolEntry');
    }
    for (const item of parsed as Array<PoolEntryJson | null>) {
      if (item) {
        const entry = PoolEntry.fromJSON(item);
        this.entries.set(entry.key, entry);
      }
    }
  }

  /** The entry for the project and branch (refreshing its last-used time), or a new created entry. */
  getOrCreate(cfg: Config, branch: string, _signal?: AbortSignal): PoolEntry {
    const key = this.generateKey(cfg, branch);
    const existing = this.get(key);
    if (existing) {
      existing.lastUsed = new Date();
      return existing;
    }

    const now = new Date();
    const entry = new PoolEntry({
      key,
      status: ContainerStatus.Created,
      createdAt: now,
      lastUsed: new Date(now),
      projectDir: cfg.projectDir,
      branch,
    });
    this.add(entry);
    return entry;
  }

  /** The Docker client the pool was created with (unused by the pool itself, as in Go). */
  get dockerClient(): DockerClient | null | undefined {
    return this.client;
  }
}
