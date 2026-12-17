import { describe, expect, it } from 'vitest';
import { HOUR } from '@/common/duration';
import { Cache, CacheEntry } from '@/build/cache';
import { tempDir } from '@test/support/testutil';

const hoursAgo = (hours: number): Date => new Date(Date.now() - hours * 3600 * 1000);

describe('Cache', () => {
  it('TestCacheNew', () => {
    expect(new Cache(tempDir())).toBeDefined();
  });

  it('TestCachePutAndGet', () => {
    const cache = new Cache(tempDir());
    cache.put(
      new CacheEntry({ key: 'test-key-123', imageId: 'sha256:abc123', createdAt: new Date(), lastUsed: new Date() }),
    );

    const got = cache.get('test-key-123');
    expect(got).toBeDefined();
    expect(got?.imageId).toBe('sha256:abc123');
  });

  it('TestCacheGetMiss', () => {
    const cache = new Cache(tempDir());
    expect(cache.get('nonexistent-key')).toBeUndefined();
  });

  it('TestCacheUpdateLastUsed', () => {
    const cache = new Cache(tempDir());
    const oldTime = hoursAgo(24);
    cache.put(new CacheEntry({ key: 'test-key', imageId: 'sha256:abc123', createdAt: oldTime, lastUsed: oldTime }));

    const got = cache.get('test-key');
    expect(got?.lastUsed.getTime()).toBeGreaterThan(oldTime.getTime());
  });

  it('TestCacheDelete', () => {
    const cache = new Cache(tempDir());
    cache.put(
      new CacheEntry({ key: 'test-key', imageId: 'sha256:abc123', createdAt: new Date(), lastUsed: new Date() }),
    );
    cache.delete('test-key');
    expect(cache.get('test-key')).toBeUndefined();
  });

  it('TestCacheCleanup', () => {
    const cache = new Cache(tempDir());
    cache.put(
      new CacheEntry({ key: 'old-key', imageId: 'sha256:old123', createdAt: hoursAgo(48), lastUsed: hoursAgo(48) }),
    );
    cache.put(
      new CacheEntry({ key: 'new-key', imageId: 'sha256:new123', createdAt: new Date(), lastUsed: new Date() }),
    );

    expect(cache.cleanup(24 * HOUR)).toBe(1);
    expect(cache.get('old-key')).toBeUndefined();
    expect(cache.get('new-key')).toBeDefined();
  });

  it('TestCacheList', () => {
    const cache = new Cache(tempDir());
    for (const [key, imageId] of [
      ['key1', 'sha256:111'],
      ['key2', 'sha256:222'],
      ['key3', 'sha256:333'],
    ] as const) {
      cache.put(new CacheEntry({ key, imageId, createdAt: new Date(), lastUsed: new Date() }));
    }
    expect(cache.list()).toHaveLength(3);
  });

  it('TestCachePersistence', () => {
    const dir = tempDir();
    const cache1 = new Cache(dir);
    cache1.put(
      new CacheEntry({ key: 'persist-key', imageId: 'sha256:persist123', createdAt: new Date(), lastUsed: new Date() }),
    );

    const cache2 = new Cache(dir);
    const got = cache2.get('persist-key');
    expect(got).toBeDefined();
    expect(got?.imageId).toBe('sha256:persist123');
  });

  it('TestCacheInvalidation', () => {
    const cache = new Cache(tempDir());
    cache.put(
      new CacheEntry({ key: 'test-key', imageId: 'sha256:abc123', createdAt: new Date(), lastUsed: new Date() }),
    );
    cache.put(
      new CacheEntry({ key: 'test-key', imageId: 'sha256:def456', createdAt: new Date(), lastUsed: new Date() }),
    );
    expect(cache.get('test-key')?.imageId).toBe('sha256:def456');
  });

  it('TestCacheEntryExpired', () => {
    const entry = new CacheEntry({ key: 'test', lastUsed: hoursAgo(48), createdAt: hoursAgo(48) });
    expect(entry.isExpired(24 * HOUR)).toBe(true);
    expect(entry.isExpired(72 * HOUR)).toBe(false);
  });

  it('TestCacheSize', () => {
    const cache = new Cache(tempDir());
    expect(cache.size()).toBe(0);
    cache.put(new CacheEntry({ key: 'key1', imageId: 'sha256:111', createdAt: new Date(), lastUsed: new Date() }));
    expect(cache.size()).toBe(1);
  });

  it('TestCacheClear', () => {
    const cache = new Cache(tempDir());
    cache.put(new CacheEntry({ key: 'key1', imageId: 'sha256:111', createdAt: new Date(), lastUsed: new Date() }));
    cache.put(new CacheEntry({ key: 'key2', imageId: 'sha256:222', createdAt: new Date(), lastUsed: new Date() }));
    cache.clear();
    expect(cache.size()).toBe(0);
  });

  it('writes the Go index format (snake_case keys)', () => {
    const dir = tempDir();
    const cache = new Cache(dir);
    cache.put(new CacheEntry({ key: 'k', imageId: 'sha256:1', createdAt: new Date(0), lastUsed: new Date(0) }));
    const reloaded = new Cache(dir);
    const entry = reloaded.list()[0];
    expect(JSON.parse(JSON.stringify(entry))).toEqual({
      key: 'k',
      image_id: 'sha256:1',
      created_at: '1970-01-01T00:00:00.000Z',
      last_used: '1970-01-01T00:00:00.000Z',
    });
  });
});
