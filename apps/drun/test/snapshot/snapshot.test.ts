import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HOUR } from '@/common/duration';
import {
  ExportOptions,
  generateSnapshotId,
  ImportOptions,
  parseSnapshotMetadata,
  type SnapshotDockerClient,
  SnapshotInfo,
  SnapshotList,
  SnapshotManager,
  SnapshotOptions,
  SnapshotStore,
  validateSnapshotName,
} from '@/snapshot/snapshot';
import { tempDir } from '@test/support/testutil';

describe('snapshot', () => {
  it('SnapshotManagerNew', () => {
    expect(new SnapshotManager(null)).toBeDefined();
  });

  it('SnapshotInfoNew', () => {
    const info = new SnapshotInfo({
      id: 'snap123',
      name: 'my-snapshot',
      containerId: 'container456',
      imageId: 'image789',
      createdAt: new Date(),
    });
    expect(info.id).toBe('snap123');
    expect(info.name).toBe('my-snapshot');
    expect(info.containerId).toBe('container456');
  });

  it('SnapshotInfoFullName', () => {
    expect(new SnapshotInfo({ name: 'my-snapshot', project: 'myproject' }).fullName()).toBe('myproject:my-snapshot');
    expect(new SnapshotInfo({ name: 'my-snapshot' }).fullName()).toBe('my-snapshot');
  });

  it('SnapshotInfoAge', () => {
    const age = new SnapshotInfo({ createdAt: new Date(Date.now() - 3_600_000) }).age();
    expect(age).toBeGreaterThanOrEqual(1 * HOUR);
    expect(age).toBeLessThan(2 * HOUR);
  });

  it('SnapshotOptionsNew', () => {
    expect(new SnapshotOptions().pause).toBe(true);
  });

  it('SnapshotOptionsWithComment', () => {
    expect(new SnapshotOptions().withComment('Test snapshot').comment).toBe('Test snapshot');
  });

  it('SnapshotOptionsWithAuthor', () => {
    expect(new SnapshotOptions().withAuthor('testuser').author).toBe('testuser');
  });

  it('SnapshotOptionsWithPause', () => {
    expect(new SnapshotOptions().withPause(true).pause).toBe(true);
  });

  it('SnapshotListEmpty', () => {
    expect(new SnapshotList().snapshots).toEqual([]);
  });

  it('SnapshotListAdd', () => {
    const list = new SnapshotList();
    list.add(new SnapshotInfo({ name: 'test' }));
    expect(list.snapshots).toHaveLength(1);
  });

  it('SnapshotListGetByName', () => {
    const list = new SnapshotList();
    list.add(new SnapshotInfo({ name: 'snap1', id: 'id1' }));
    list.add(new SnapshotInfo({ name: 'snap2', id: 'id2' }));
    expect(list.getByName('snap1')?.id).toBe('id1');
  });

  it('SnapshotListGetByNameNotFound', () => {
    expect(new SnapshotList().getByName('nonexistent')).toBeUndefined();
  });

  it('SnapshotListGetByID', () => {
    const list = new SnapshotList();
    list.add(new SnapshotInfo({ name: 'snap1', id: 'id1' }));
    expect(list.getById('id1')?.name).toBe('snap1');
  });

  it('SnapshotListFilter', () => {
    const list = new SnapshotList();
    list.add(new SnapshotInfo({ name: 'snap1', project: 'project1' }));
    list.add(new SnapshotInfo({ name: 'snap2', project: 'project1' }));
    list.add(new SnapshotInfo({ name: 'snap3', project: 'project2' }));
    expect(list.filterByProject('project1').snapshots).toHaveLength(2);
  });

  it('SnapshotListSortByDate', () => {
    const list = new SnapshotList();
    const now = Date.now();
    list.add(new SnapshotInfo({ name: 'old', createdAt: new Date(now - 7_200_000) }));
    list.add(new SnapshotInfo({ name: 'new', createdAt: new Date(now) }));
    list.add(new SnapshotInfo({ name: 'mid', createdAt: new Date(now - 3_600_000) }));
    list.sortByDate();
    expect(list.snapshots[0]?.name).toBe('new');
    expect(list.snapshots[2]?.name).toBe('old');
  });

  it.each([
    ['valid-name', true],
    ['valid_name', true],
    ['valid123', true],
    ['Valid-Name_123', true],
    ['', false],
    ['invalid name', false],
    ['invalid/name', false],
    ['invalid:name', false],
    ['.invalid', false],
  ])('SnapshotNameValidate %j', (name, valid) => {
    if (valid) {
      expect(() => validateSnapshotName(name)).not.toThrow();
    } else {
      expect(() => validateSnapshotName(name)).toThrow();
    }
  });

  it('SnapshotImageTag', () => {
    expect(new SnapshotInfo({ name: 'my-snapshot', project: 'myproject' }).imageTag()).toBe(
      'drun-snapshot-myproject:my-snapshot',
    );
  });

  it('SnapshotImageTagNoProject', () => {
    expect(new SnapshotInfo({ name: 'my-snapshot' }).imageTag()).toBe('drun-snapshot:my-snapshot');
  });

  it('SnapshotStoreNew', () => {
    expect(new SnapshotStore(tempDir())).toBeDefined();
  });

  it('SnapshotStoreSaveLoad', () => {
    const store = new SnapshotStore(tempDir());
    const info = new SnapshotInfo({
      id: 'snap123',
      name: 'test-snapshot',
      project: 'myproject',
      createdAt: new Date(),
    });
    store.save(info);
    const loaded = store.load('snap123');
    expect(loaded.name).toBe(info.name);
    expect(loaded.project).toBe(info.project);
    expect(loaded.createdAt.getTime()).toBe(info.createdAt.getTime());
  });

  it('SnapshotStoreLoadNotFound', () => {
    expect(() => new SnapshotStore(tempDir()).load('nonexistent')).toThrow(/^failed to read snapshot info: /);
  });

  it('SnapshotStoreList', () => {
    const store = new SnapshotStore(tempDir());
    store.save(new SnapshotInfo({ id: 'id1', name: 'snap1' }));
    store.save(new SnapshotInfo({ id: 'id2', name: 'snap2' }));
    expect(store.list().snapshots).toHaveLength(2);
  });

  it('SnapshotStoreDelete', () => {
    const store = new SnapshotStore(tempDir());
    store.save(new SnapshotInfo({ id: 'snap123', name: 'test' }));
    store.delete('snap123');
    expect(() => store.load('snap123')).toThrow();
  });

  it('ExportOptionsNew', () => {
    expect(new ExportOptions().compression).toBe('none');
  });

  it('ExportOptionsWithCompression', () => {
    expect(new ExportOptions().withCompression('gzip').compression).toBe('gzip');
  });

  it('ExportOptionsWithOutput', () => {
    expect(new ExportOptions().withOutput('/tmp/snapshot.tar.gz').output).toBe('/tmp/snapshot.tar.gz');
  });

  it('ImportOptionsNew', () => {
    expect(new ImportOptions()).toBeDefined();
  });

  it('ImportOptionsWithName', () => {
    expect(new ImportOptions().withName('imported-snapshot').name).toBe('imported-snapshot');
  });

  it('ImportOptionsWithProject', () => {
    expect(new ImportOptions().withProject('myproject').project).toBe('myproject');
  });

  it('SnapshotExportFileName', () => {
    expect(new SnapshotInfo({ name: 'my-snapshot', project: 'myproject' }).exportFileName()).toBe(
      'myproject-my-snapshot.tar',
    );
  });

  it('SnapshotExportFileNameNoProject', () => {
    expect(new SnapshotInfo({ name: 'my-snapshot' }).exportFileName()).toBe('my-snapshot.tar');
  });

  it('SnapshotMetadata', () => {
    const metadata = new SnapshotInfo({
      id: 'snap123',
      name: 'test',
      project: 'myproject',
      containerId: 'container456',
      comment: 'Test comment',
      author: 'testuser',
    }).metadata();
    expect(metadata['drun.snapshot.id']).toBe('snap123');
    expect(metadata['drun.snapshot.name']).toBe('test');
    expect(metadata['drun.snapshot.project']).toBe('myproject');
    expect(metadata['drun.snapshot.created_at']).toBe('0001-01-01T00:00:00Z');
  });

  it('ParseSnapshotMetadata', () => {
    const info = parseSnapshotMetadata({
      'drun.snapshot.id': 'snap123',
      'drun.snapshot.name': 'test',
      'drun.snapshot.project': 'myproject',
    });
    expect(info.id).toBe('snap123');
    expect(info.name).toBe('test');
    expect(info.project).toBe('myproject');
  });

  it('Metadata round-trips the creation time', () => {
    const createdAt = new Date('2026-12-17T10:20:30Z');
    const parsed = parseSnapshotMetadata(new SnapshotInfo({ id: 'x', createdAt }).metadata());
    expect(parsed.createdAt.getTime()).toBe(createdAt.getTime());
  });

  it('SnapshotStoreDir', () => {
    const dir = tempDir();
    new SnapshotStore(dir).save(new SnapshotInfo({ id: 'snap123', name: 'test' }));
    expect(existsSync(join(dir, 'snap123.json'))).toBe(true);
  });

  it('Store JSON uses the Go field names and reads Go-written files', () => {
    const dir = tempDir();
    const store = new SnapshotStore(dir);
    store.save(new SnapshotInfo({ id: 'a', name: 'n', createdAt: new Date('2026-01-02T03:04:05Z') }));
    expect(JSON.parse(readFileSync(join(dir, 'a.json'), 'utf8'))).toEqual({
      id: 'a',
      name: 'n',
      project: '',
      container_id: '',
      image_id: '',
      comment: '',
      author: '',
      size: 0,
      created_at: '2026-01-02T03:04:05Z',
    });

    writeFileSync(
      join(dir, 'go.json'),
      JSON.stringify({ id: 'go', name: 'g', image_id: 'sha256:1', created_at: '2026-01-02T00:04:05.123456789-03:00' }),
    );
    const fromGo = store.load('go');
    expect(fromGo.imageId).toBe('sha256:1');
    expect(fromGo.createdAt.toISOString()).toBe('2026-01-02T03:04:05.123Z');
  });

  it('generateSnapshotId is unique and prefixed', () => {
    const a = generateSnapshotId();
    const b = generateSnapshotId();
    expect(a).toMatch(/^snap_\d+$/);
    expect(a).not.toBe(b);
  });

  describe('SnapshotManager with a fake Docker client', () => {
    function fakeClient(): SnapshotDockerClient & { calls: string[] } {
      const calls: string[] = [];
      return {
        calls,
        containerCommit: (id, options) => {
          calls.push(`commit ${id} ${options.reference}`);
          return Promise.resolve({ id: 'sha256:img' });
        },
        containerCreate: (config) => {
          calls.push(`create ${config.Image}`);
          return Promise.resolve({ id: 'new-container' });
        },
        imageList: () =>
          Promise.resolve([
            { Id: 'sha256:a', RepoTags: ['drun-snapshot-p:labelled'], Created: 1000, Size: 10 },
            { Id: 'sha256:b', RepoTags: ['drun-snapshot:plain'], Created: 2000, Size: 20 },
            { Id: 'sha256:c', RepoTags: ['alpine:latest'], Created: 3000, Size: 30 },
          ] as Awaited<ReturnType<SnapshotDockerClient['imageList']>>),
        imageInspect: (ref) =>
          Promise.resolve({
            Config: {
              Labels:
                ref === 'sha256:a'
                  ? {
                      'drun.snapshot.id': 'snap_1',
                      'drun.snapshot.name': 'labelled',
                      'drun.snapshot.created_at': '2026-01-01T00:00:00Z',
                    }
                  : {},
            },
          } as unknown as Awaited<ReturnType<SnapshotDockerClient['imageInspect']>>),
        imageRemove: (ref) => {
          calls.push(`rmi ${ref}`);
          return Promise.resolve();
        },
      };
    }

    it('requires a client', async () => {
      const manager = new SnapshotManager(null);
      await expect(manager.create('c', 'n', 'p')).rejects.toThrow('no Docker client available');
      await expect(manager.list()).rejects.toThrow('no Docker client available');
    });

    it('creates, lists, restores and deletes', async () => {
      const client = fakeClient();
      const store = new SnapshotStore(tempDir());
      const manager = new SnapshotManager(client).withStore(store);

      await expect(manager.create('c1', 'bad name', 'p')).rejects.toThrow('invalid snapshot name');
      const info = await manager.create('c1', 'snap', 'proj', new SnapshotOptions().withComment('hi'));
      expect(info.imageId).toBe('sha256:img');
      expect(client.calls).toContain('commit c1 drun-snapshot-proj:snap');
      expect(store.load(info.id).comment).toBe('hi');

      const list = await manager.list();
      expect(list.snapshots.map((s) => s.name)).toEqual(['snap', 'labelled', 'plain']);
      expect(list.getByName('plain')?.imageId).toBe('sha256:b');
      expect(list.getByName('plain')?.size).toBe(20);

      await expect(manager.restore(info.id)).resolves.toBe('new-container');
      expect(client.calls).toContain('create drun-snapshot-proj:snap');

      await manager.delete(info.id);
      expect(client.calls).toContain('rmi sha256:img');
      expect(() => store.load(info.id)).toThrow();
      await expect(manager.delete(info.id)).rejects.toThrow(/^snapshot not found: /);
    });

    it('restore and delete need a store', async () => {
      const manager = new SnapshotManager(fakeClient());
      await expect(manager.restore('x')).rejects.toThrow('no snapshot store configured');
      await expect(manager.delete('x')).rejects.toThrow('no snapshot store configured');
    });
  });
});
