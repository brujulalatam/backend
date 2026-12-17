import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MILLISECOND } from '@/common/duration';
import { parseGoTime, zeroTime } from '@/common/go-time';

type CacheEntryFields = Pick<CacheEntry, 'key' | 'imageId' | 'createdAt' | 'lastUsed'>;

interface CacheEntryJson {
  key?: string;
  image_id?: string;
  created_at?: string;
  last_used?: string;
}

/** One built image in the build cache, keyed by build key. */
export class CacheEntry {
  key = '';
  imageId = '';
  createdAt: Date = zeroTime();
  lastUsed: Date = zeroTime();

  constructor(init: Partial<CacheEntryFields> = {}) {
    Object.assign(this, init);
  }

  /** True when the entry was last used more than `maxAge` nanoseconds ago. */
  isExpired(maxAge: number): boolean {
    return (Date.now() - this.lastUsed.getTime()) * MILLISECOND > maxAge;
  }

  toJSON(): CacheEntryJson {
    return {
      key: this.key,
      image_id: this.imageId,
      created_at: this.createdAt.toISOString(),
      last_used: this.lastUsed.toISOString(),
    };
  }

  static fromJSON(json: CacheEntryJson): CacheEntry {
    return new CacheEntry({
      key: json.key ?? '',
      imageId: json.image_id ?? '',
      createdAt: parseGoTime(json.created_at),
      lastUsed: parseGoTime(json.last_used),
    });
  }
}

/** Build cache persisted at `<dir>/cache/index.json`. */
export class Cache {
  private entries = new Map<string, CacheEntry>();

  /** Loads the existing index; throws when it exists but cannot be read or parsed. */
  constructor(private readonly dir: string) {
    this.load();
  }

  private indexPath(): string {
    return join(this.dir, 'cache', 'index.json');
  }

  private load(): void {
    let data: string;
    try {
      data = readFileSync(this.indexPath(), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw err;
    }
    const parsed: unknown = JSON.parse(data);
    if (!Array.isArray(parsed)) {
      if (parsed === null) {
        return;
      }
      throw new Error('json: cannot unmarshal object into Go value of type []*build.CacheEntry');
    }
    for (const item of parsed as Array<CacheEntryJson | null>) {
      if (item) {
        const entry = CacheEntry.fromJSON(item);
        this.entries.set(entry.key, entry);
      }
    }
  }

  private save(): void {
    const data = JSON.stringify([...this.entries.values()], null, 2);
    mkdirSync(dirname(this.indexPath()), { recursive: true });
    writeFileSync(this.indexPath(), data, { mode: 0o644 });
  }

  /** The entry for `key` (its last-used time is refreshed and saved), or `undefined`. */
  get(key: string, _signal?: AbortSignal): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    entry.lastUsed = new Date();
    this.save();
    return entry;
  }

  put(entry: CacheEntry, _signal?: AbortSignal): void {
    this.entries.set(entry.key, entry);
    this.save();
  }

  delete(key: string, _signal?: AbortSignal): void {
    this.entries.delete(key);
    this.save();
  }

  list(_signal?: AbortSignal): CacheEntry[] {
    return [...this.entries.values()];
  }

  /** Removes entries unused for more than `maxAge` nanoseconds; returns how many were removed. */
  cleanup(maxAge: number, _signal?: AbortSignal): number {
    const toRemove = [...this.entries.entries()].filter(([, entry]) => entry.isExpired(maxAge)).map(([key]) => key);
    for (const key of toRemove) {
      this.entries.delete(key);
    }
    if (toRemove.length > 0) {
      this.save();
    }
    return toRemove.length;
  }

  size(): number {
    return this.entries.size;
  }

  clear(_signal?: AbortSignal): void {
    this.entries = new Map();
    this.save();
  }
}
