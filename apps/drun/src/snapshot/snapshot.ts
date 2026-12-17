import { type Dirent, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatRfc3339 } from '@/common/format';
import { wrapError } from '@/common/errors';
import { MILLISECOND } from '@/common/duration';
import type { DockerClient } from '@/runtime/docker-client';

/** The Docker operations the snapshot manager uses (a subset of `DockerClient`). */
export type SnapshotDockerClient = Pick<
  DockerClient,
  'containerCommit' | 'containerCreate' | 'imageList' | 'imageInspect' | 'imageRemove'
>;

/** The JSON stored for a snapshot in `<store>/<id>.json` (Go JSON field names). */
interface SnapshotInfoJson {
  id: string;
  name: string;
  project: string;
  container_id: string;
  image_id: string;
  comment: string;
  author: string;
  size: number;
  created_at: string;
}

/** Go's zero `time.Time`. */
const ZERO_TIME = new Date('0001-01-01T00:00:00Z');

function isZeroTime(date: Date): boolean {
  return date.getTime() === ZERO_TIME.getTime();
}

/** Go's `time.Time` JSON encoding (RFC 3339 with nanoseconds trimmed). */
function timeToJson(date: Date): string {
  if (isZeroTime(date)) {
    return '0001-01-01T00:00:00Z';
  }
  return date.toISOString().replace('.000Z', 'Z');
}

/** Parses an RFC 3339 time; `undefined` when it is not valid. */
function parseRfc3339(value: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return undefined;
  }
  if (value === '0001-01-01T00:00:00Z') {
    return new Date(ZERO_TIME.getTime());
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

type SnapshotInfoInit = Partial<
  Pick<
    SnapshotInfo,
    'id' | 'name' | 'project' | 'containerId' | 'imageId' | 'comment' | 'author' | 'size' | 'createdAt'
  >
>;

/** A committed container image used as a snapshot. */
export class SnapshotInfo {
  id = '';
  name = '';
  project = '';
  containerId = '';
  imageId = '';
  comment = '';
  author = '';
  size = 0;
  createdAt: Date = new Date(ZERO_TIME.getTime());

  constructor(init: SnapshotInfoInit = {}) {
    Object.assign(this, init);
  }

  static fromJSON(value: unknown): SnapshotInfo {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('json: cannot unmarshal non-object into Go value of type snapshot.SnapshotInfo');
    }
    const raw = value as Partial<Record<keyof SnapshotInfoJson, unknown>>;
    const str = (field: keyof SnapshotInfoJson): string =>
      typeof raw[field] === 'string' ? (raw[field] as string) : '';
    let createdAt = new Date(ZERO_TIME.getTime());
    if (typeof raw.created_at === 'string') {
      const parsed = parseRfc3339(raw.created_at);
      if (!parsed) {
        throw new Error(`parsing time "${raw.created_at}" as RFC3339: cannot parse`);
      }
      createdAt = parsed;
    }
    return new SnapshotInfo({
      id: str('id'),
      name: str('name'),
      project: str('project'),
      containerId: str('container_id'),
      imageId: str('image_id'),
      comment: str('comment'),
      author: str('author'),
      size: typeof raw.size === 'number' ? raw.size : 0,
      createdAt,
    });
  }

  toJSON(): SnapshotInfoJson {
    return {
      id: this.id,
      name: this.name,
      project: this.project,
      container_id: this.containerId,
      image_id: this.imageId,
      comment: this.comment,
      author: this.author,
      size: this.size,
      created_at: timeToJson(this.createdAt),
    };
  }

  /** `project:name`, or just the name without a project. */
  fullName(): string {
    return this.project !== '' ? `${this.project}:${this.name}` : this.name;
  }

  /** Time since creation, in nanoseconds. */
  age(): number {
    return (Date.now() - this.createdAt.getTime()) * MILLISECOND;
  }

  imageTag(): string {
    return this.project !== '' ? `drun-snapshot-${this.project}:${this.name}` : `drun-snapshot:${this.name}`;
  }

  exportFileName(): string {
    return this.project !== '' ? `${this.project}-${this.name}.tar` : `${this.name}.tar`;
  }

  /** Image labels describing the snapshot. */
  metadata(): Record<string, string> {
    return {
      'drun.snapshot.id': this.id,
      'drun.snapshot.name': this.name,
      'drun.snapshot.project': this.project,
      'drun.snapshot.container_id': this.containerId,
      'drun.snapshot.comment': this.comment,
      'drun.snapshot.author': this.author,
      'drun.snapshot.created_at': isZeroTime(this.createdAt) ? '0001-01-01T00:00:00Z' : formatRfc3339(this.createdAt),
    };
  }
}

/** Reads the snapshot labels written by `metadata()`. */
export function parseSnapshotMetadata(labels: Readonly<Record<string, string>> | null | undefined): SnapshotInfo {
  const get = (key: string): string => labels?.[key] ?? '';
  const info = new SnapshotInfo({
    id: get('drun.snapshot.id'),
    name: get('drun.snapshot.name'),
    project: get('drun.snapshot.project'),
    containerId: get('drun.snapshot.container_id'),
    comment: get('drun.snapshot.comment'),
    author: get('drun.snapshot.author'),
  });
  const createdAt = parseRfc3339(get('drun.snapshot.created_at'));
  if (createdAt) {
    info.createdAt = createdAt;
  }
  return info;
}

export class SnapshotOptions {
  comment = '';
  author = '';
  pause = true;

  withComment(comment: string): this {
    this.comment = comment;
    return this;
  }

  withAuthor(author: string): this {
    this.author = author;
    return this;
  }

  withPause(pause: boolean): this {
    this.pause = pause;
    return this;
  }
}

export class SnapshotList {
  snapshots: SnapshotInfo[] = [];

  add(info: SnapshotInfo): void {
    this.snapshots.push(info);
  }

  getByName(name: string): SnapshotInfo | undefined {
    return this.snapshots.find((s) => s.name === name);
  }

  getById(id: string): SnapshotInfo | undefined {
    return this.snapshots.find((s) => s.id === id);
  }

  filterByProject(project: string): SnapshotList {
    const result = new SnapshotList();
    for (const snapshot of this.snapshots) {
      if (snapshot.project === project) {
        result.add(snapshot);
      }
    }
    return result;
  }

  /** Newest first. */
  sortByDate(): void {
    this.snapshots.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }
}

const SNAPSHOT_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export function validateSnapshotName(name: string): void {
  if (name === '') {
    throw new Error('snapshot name cannot be empty');
  }
  if (!SNAPSHOT_NAME_PATTERN.test(name)) {
    throw new Error(
      'invalid snapshot name: must start with a letter and contain only letters, numbers, underscores, and hyphens',
    );
  }
}

/** Snapshot metadata stored as one JSON file per snapshot id. */
export class SnapshotStore {
  constructor(readonly dir: string) {}

  save(info: SnapshotInfo): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o755 });
    } catch (err) {
      throw wrapError('failed to create store directory', err);
    }
    const data = JSON.stringify(info.toJSON(), null, 2);
    try {
      writeFileSync(join(this.dir, `${info.id}.json`), data, { mode: 0o644 });
    } catch (err) {
      throw wrapError('failed to write snapshot info', err);
    }
  }

  load(id: string): SnapshotInfo {
    let data: string;
    try {
      data = readFileSync(join(this.dir, `${id}.json`), 'utf8');
    } catch (err) {
      throw wrapError('failed to read snapshot info', err);
    }
    try {
      return SnapshotInfo.fromJSON(JSON.parse(data));
    } catch (err) {
      throw wrapError('failed to unmarshal snapshot info', err);
    }
  }

  list(): SnapshotList {
    const list = new SnapshotList();
    let entries: Dirent[];
    try {
      entries = readdirSync(this.dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return list;
      }
      throw wrapError('failed to read store directory', err);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory() || !entry.name.endsWith('.json')) {
        continue;
      }
      try {
        list.add(this.load(entry.name.slice(0, -'.json'.length)));
      } catch {
        continue;
      }
    }
    return list;
  }

  delete(id: string): void {
    try {
      rmSync(join(this.dir, `${id}.json`));
    } catch (err) {
      throw wrapError('failed to delete snapshot info', err);
    }
  }
}

export class ExportOptions {
  compression = 'none';
  output = '';

  withCompression(compression: string): this {
    this.compression = compression;
    return this;
  }

  withOutput(output: string): this {
    this.output = output;
    return this;
  }
}

export class ImportOptions {
  name = '';
  project = '';

  withName(name: string): this {
    this.name = name;
    return this;
  }

  withProject(project: string): this {
    this.project = project;
    return this;
  }
}

let lastSnapshotNanos = 0n;

/** `snap_<unix nanoseconds>`, strictly increasing within the process. */
export function generateSnapshotId(): string {
  let nanos = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n);
  if (nanos <= lastSnapshotNanos) {
    nanos = lastSnapshotNanos + 1n;
  }
  lastSnapshotNanos = nanos;
  return `snap_${nanos}`;
}

/** Creates, lists, restores and deletes container snapshots (committed images). */
export class SnapshotManager {
  private store?: SnapshotStore;

  constructor(readonly client: SnapshotDockerClient | null = null) {}

  withStore(store: SnapshotStore): this {
    this.store = store;
    return this;
  }

  async create(
    containerId: string,
    name: string,
    project: string,
    opts?: SnapshotOptions | null,
    signal?: AbortSignal,
  ): Promise<SnapshotInfo> {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    validateSnapshotName(name);
    const options = opts ?? new SnapshotOptions();

    const info = new SnapshotInfo({
      id: generateSnapshotId(),
      name,
      project,
      containerId,
      comment: options.comment,
      author: options.author,
      createdAt: new Date(),
    });

    let commit: { id: string };
    try {
      commit = await this.client.containerCommit(
        containerId,
        { reference: info.imageTag(), comment: options.comment, author: options.author, pause: options.pause },
        signal,
      );
    } catch (err) {
      throw wrapError('failed to commit container', err);
    }
    info.imageId = commit.id;

    if (this.store) {
      try {
        this.store.save(info);
      } catch (err) {
        throw wrapError('failed to save snapshot info', err);
      }
    }
    return info;
  }

  async list(signal?: AbortSignal): Promise<SnapshotList> {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    const list = new SnapshotList();

    let images: Awaited<ReturnType<SnapshotDockerClient['imageList']>>;
    try {
      images = await this.client.imageList({}, signal);
    } catch (err) {
      throw wrapError('failed to list images', err);
    }

    for (const img of images) {
      for (const tag of img.RepoTags ?? []) {
        if (!tag.startsWith('drun-snapshot')) {
          continue;
        }
        let labels: Record<string, string> | undefined;
        try {
          const inspect = await this.client.imageInspect(img.Id, signal);
          labels = (inspect.Config as { Labels?: Record<string, string> } | undefined)?.Labels ?? undefined;
        } catch {
          continue;
        }
        const info = parseSnapshotMetadata(labels);
        if (info.id === '') {
          const colon = tag.indexOf(':');
          if (colon !== -1) {
            info.name = tag.slice(colon + 1);
          }
          info.imageId = img.Id;
          info.createdAt = new Date(img.Created * 1000);
        }
        info.size = img.Size;
        list.add(info);
        break;
      }
    }

    if (this.store) {
      try {
        for (const stored of this.store.list().snapshots) {
          if (!list.getById(stored.id)) {
            list.add(stored);
          }
        }
      } catch {
        // Go ignores store errors here.
      }
    }

    list.sortByDate();
    return list;
  }

  /** Creates a container from the snapshot image; resolves with the new container id. */
  async restore(snapshotId: string, signal?: AbortSignal): Promise<string> {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    if (!this.store) {
      throw new Error('no snapshot store configured');
    }
    let info: SnapshotInfo;
    try {
      info = this.store.load(snapshotId);
    } catch (err) {
      throw wrapError('snapshot not found', err);
    }
    try {
      const created = await this.client.containerCreate({ Image: info.imageTag() }, undefined, undefined, '', signal);
      return created.id;
    } catch (err) {
      throw wrapError('failed to create container from snapshot', err);
    }
  }

  async delete(snapshotId: string, signal?: AbortSignal): Promise<void> {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    if (!this.store) {
      throw new Error('no snapshot store configured');
    }
    let info: SnapshotInfo;
    try {
      info = this.store.load(snapshotId);
    } catch (err) {
      throw wrapError('snapshot not found', err);
    }
    try {
      await this.client.imageRemove(info.imageId, { force: false }, signal);
    } catch (err) {
      throw wrapError('failed to remove snapshot image', err);
    }
    try {
      this.store.delete(snapshotId);
    } catch (err) {
      throw wrapError('failed to delete snapshot info', err);
    }
  }
}
