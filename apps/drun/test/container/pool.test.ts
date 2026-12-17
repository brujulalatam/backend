import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Config } from '@/config/config';
import { ContainerStatus, containerStatusString, Pool, PoolEntry } from '@/container/pool';
import { tempDir } from '@test/support/testutil';

const project = (projectDir: string): Config => new Config({ image: 'golang:1.22', projectDir });

function poolWith(entries: PoolEntry[]): Pool {
  const pool = new Pool(null);
  for (const entry of entries) {
    pool.add(entry);
  }
  return pool;
}

describe('Pool', () => {
  it('TestPoolNew', () => {
    expect(new Pool(null)).toBeDefined();
  });

  it('TestPoolKeyGeneration', () => {
    const key = new Pool(null).generateKey(project('/home/user/myproject'), 'main');
    expect(key).toContain('drun-');
    expect(key).toHaveLength(20);
  });

  it('TestPoolKeyDifferentProjects', () => {
    const pool = new Pool(null);
    expect(pool.generateKey(project('/home/user/project1'), 'main')).not.toBe(
      pool.generateKey(project('/home/user/project2'), 'main'),
    );
  });

  it('TestPoolKeyBranchIsolation', () => {
    const pool = new Pool(null);
    const cfg = project('/home/user/myproject');
    expect(pool.generateKey(cfg, 'main')).not.toBe(pool.generateKey(cfg, 'feature-branch'));
  });

  it('TestPoolKeySameBranch', () => {
    const pool = new Pool(null);
    const cfg = project('/home/user/myproject');
    expect(pool.generateKey(cfg, 'main')).toBe(pool.generateKey(cfg, 'main'));
  });

  it('TestPoolEntryAdd', () => {
    const pool = poolWith([
      new PoolEntry({
        containerId: 'abc123',
        key: 'drun-test-key',
        imageId: 'sha256:image123',
        status: ContainerStatus.Running,
      }),
    ]);
    expect(pool.size()).toBe(1);
  });

  it('TestPoolEntryGet', () => {
    const pool = poolWith([
      new PoolEntry({
        containerId: 'abc123',
        key: 'drun-test-key',
        imageId: 'sha256:image123',
        status: ContainerStatus.Running,
      }),
    ]);
    expect(pool.get('drun-test-key')?.containerId).toBe('abc123');
  });

  it('TestPoolEntryGetNotFound', () => {
    expect(new Pool(null).get('nonexistent')).toBeUndefined();
  });

  it('TestPoolEntryRemove', () => {
    const pool = poolWith([
      new PoolEntry({
        containerId: 'abc123',
        key: 'drun-test-key',
        imageId: 'sha256:image123',
        status: ContainerStatus.Running,
      }),
    ]);
    pool.remove('drun-test-key');
    expect(pool.size()).toBe(0);
    expect(pool.get('drun-test-key')).toBeUndefined();
  });

  const threeEntries = (): PoolEntry[] => [
    new PoolEntry({ containerId: 'abc123', key: 'key1', status: ContainerStatus.Running }),
    new PoolEntry({ containerId: 'def456', key: 'key2', status: ContainerStatus.Stopped }),
    new PoolEntry({ containerId: 'ghi789', key: 'key3', status: ContainerStatus.Running }),
  ];

  it('TestPoolList', () => {
    expect(poolWith(threeEntries()).list()).toHaveLength(3);
  });

  it('TestPoolListRunning', () => {
    expect(poolWith(threeEntries()).listRunning()).toHaveLength(2);
  });

  it('TestPoolEntryIsRunning', () => {
    expect(new PoolEntry({ status: ContainerStatus.Running }).isRunning()).toBe(true);
    expect(new PoolEntry({ status: ContainerStatus.Stopped }).isRunning()).toBe(false);
    expect(new PoolEntry({ status: ContainerStatus.Created }).isRunning()).toBe(false);
  });

  it('TestPoolClear', () => {
    const pool = poolWith(threeEntries().slice(0, 2));
    pool.clear();
    expect(pool.size()).toBe(0);
  });

  it('TestPoolGetByContainerID', () => {
    const pool = poolWith([
      new PoolEntry({ containerId: 'abc123def456', key: 'drun-test-key', status: ContainerStatus.Running }),
    ]);
    expect(pool.getByContainerId('abc123def456')?.key).toBe('drun-test-key');
  });

  it('TestPoolGetByContainerIDNotFound', () => {
    expect(new Pool(null).getByContainerId('nonexistent')).toBeUndefined();
  });

  it('TestPoolUpdateStatus', () => {
    const pool = poolWith([
      new PoolEntry({ containerId: 'abc123', key: 'drun-test-key', status: ContainerStatus.Running }),
    ]);
    pool.updateStatus('drun-test-key', ContainerStatus.Stopped);
    expect(pool.get('drun-test-key')?.status).toBe(ContainerStatus.Stopped);
  });

  it('TestPoolPersistence', () => {
    const dir = tempDir();
    const pool1 = new Pool(null);
    pool1.setStateDir(dir);
    pool1.add(
      new PoolEntry({
        containerId: 'persist123',
        key: 'drun-persist-key',
        imageId: 'sha256:persist456',
        status: ContainerStatus.Running,
      }),
    );
    pool1.save();

    const saved = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')) as Array<Record<string, unknown>>;
    expect(saved[0]).toMatchObject({ container_id: 'persist123', key: 'drun-persist-key', status: 1 });

    const pool2 = new Pool(null);
    pool2.setStateDir(dir);
    pool2.load();
    const got = pool2.get('drun-persist-key');
    expect(got?.containerId).toBe('persist123');
    expect(got?.status).toBe(ContainerStatus.Running);
  });

  it.each([
    [ContainerStatus.Created, 'created'],
    [ContainerStatus.Running, 'running'],
    [ContainerStatus.Stopped, 'stopped'],
    [ContainerStatus.Paused, 'paused'],
    [ContainerStatus.Dead, 'dead'],
  ] as const)('TestContainerStatusString %s', (status, expected) => {
    expect(containerStatusString(status)).toBe(expected);
  });

  it('TestPoolEntryLabels', () => {
    const labels = new Pool(null).generateLabels(project('/home/user/myproject'), 'main');
    expect(labels['drun.managed']).toBe('true');
    expect(labels['drun.project']).toHaveLength(12);
    expect(labels['drun.branch']).toBe('main');
  });

  it('getOrCreate reuses the entry for the same project and branch', () => {
    const pool = new Pool(null);
    const cfg = project('/home/user/myproject');
    const first = pool.getOrCreate(cfg, 'main');
    expect(first.status).toBe(ContainerStatus.Created);
    expect(first.branch).toBe('main');
    expect(pool.getOrCreate(cfg, 'main')).toBe(first);
    expect(pool.size()).toBe(1);
  });
});
