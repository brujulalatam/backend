import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type ConnectionState,
  RemoteConfig,
  RemoteManager,
  RemoteStore,
  Syncer,
  type SyncOptions,
  type SyncStatus,
} from '@/remote/remote';
import { tempDir } from '@test/support/testutil';

describe('remote', () => {
  it('RemoteManagerNew', () => {
    expect(new RemoteManager()).toBeDefined();
  });

  it('RemoteConfigNew', () => {
    const config = new RemoteConfig({ name: 'prod', host: '192.168.1.100', user: 'deploy', port: 22 });
    expect(config.name).toBe('prod');
    expect(config.host).toBe('192.168.1.100');
    expect(config.user).toBe('deploy');
    expect(config.port).toBe(22);
  });

  it('RemoteConfigAddress', () => {
    expect(new RemoteConfig({ host: '192.168.1.100', user: 'deploy', port: 22 }).address()).toBe(
      'deploy@192.168.1.100:22',
    );
  });

  it('RemoteConfigAddressDefaultPort', () => {
    expect(new RemoteConfig({ host: '192.168.1.100', user: 'deploy' }).address()).toBe('deploy@192.168.1.100:22');
  });

  it('RemoteConfigSSHTarget', () => {
    expect(new RemoteConfig({ host: '192.168.1.100', user: 'deploy' }).sshTarget()).toBe('deploy@192.168.1.100');
  });

  it('RemoteConfigValidate', () => {
    expect(() => new RemoteConfig({ name: 'prod', host: '192.168.1.100', user: 'deploy' }).validate()).not.toThrow();
    expect(() => new RemoteConfig({ name: 'test', user: 'deploy' }).validate()).toThrow('remote host is required');
    expect(() => new RemoteConfig({ name: 'test', host: '192.168.1.100' }).validate()).toThrow(
      'remote user is required',
    );
    expect(() => new RemoteConfig({ host: '192.168.1.100', user: 'deploy' }).validate()).toThrow(
      'remote name is required',
    );
  });

  it('RemoteStoreNew', () => {
    expect(new RemoteStore(tempDir())).toBeDefined();
  });

  it('RemoteStoreAddGet', () => {
    const store = new RemoteStore(tempDir());
    store.add(new RemoteConfig({ name: 'prod', host: '192.168.1.100', user: 'deploy' }));
    expect(store.get('prod').host).toBe('192.168.1.100');
  });

  it('RemoteStoreGetNotFound', () => {
    expect(() => new RemoteStore(tempDir()).get('nonexistent')).toThrow('remote not found: nonexistent');
  });

  it('RemoteStoreList', () => {
    const store = new RemoteStore(tempDir());
    store.add(new RemoteConfig({ name: 'prod', host: '1.1.1.1', user: 'deploy' }));
    store.add(new RemoteConfig({ name: 'staging', host: '2.2.2.2', user: 'deploy' }));
    expect(store.list()).toHaveLength(2);
  });

  it('RemoteStoreRemove', () => {
    const store = new RemoteStore(tempDir());
    store.add(new RemoteConfig({ name: 'prod', host: '1.1.1.1', user: 'deploy' }));
    store.remove('prod');
    expect(() => store.get('prod')).toThrow();
  });

  it('SyncOptionsStruct', () => {
    const opts: SyncOptions = { exclude: ['*.log', 'tmp/'], delete: true, dryRun: true };
    expect(opts.exclude).toContain('*.log');
    expect(opts.exclude).toContain('tmp/');
    expect(opts.delete).toBe(true);
    expect(opts.dryRun).toBe(true);
  });

  it('SyncOptionsDefaults', () => {
    const opts: SyncOptions = {};
    expect(opts.exclude).toBeUndefined();
    expect(opts.delete ?? false).toBe(false);
    expect(opts.dryRun ?? false).toBe(false);
  });

  it('SyncStatusNew', () => {
    const status: SyncStatus = { inSync: true, localChanges: 0, remoteChanges: 0, lastSync: '' };
    expect(status.inSync).toBe(true);
    expect(status.localChanges).toBe(0);
  });

  it('SyncStatusOutOfSync', () => {
    const status: SyncStatus = { inSync: false, localChanges: 5, remoteChanges: 2, lastSync: '' };
    expect(status.inSync).toBe(false);
    expect(status.localChanges).toBe(5);
    expect(status.remoteChanges).toBe(2);
  });

  it('RemoteConnectionStateNew', () => {
    const state: ConnectionState = { connected: false, remoteName: '', error: '' };
    expect(state.connected).toBe(false);
  });

  it('RemoteConnectionStateConnected', () => {
    const state: ConnectionState = { connected: true, remoteName: 'prod', error: '' };
    expect(state.connected).toBe(true);
    expect(state.remoteName).toBe('prod');
  });

  it('Store file format matches the Go JSON', () => {
    const dir = tempDir();
    const store = new RemoteStore(dir);
    store.add(new RemoteConfig({ name: 'prod', host: 'h', user: 'u', port: 2222 }));
    expect(readFileSync(join(dir, 'prod.json'), 'utf8')).toBe(
      '{\n  "name": "prod",\n  "host": "h",\n  "user": "u",\n  "port": 2222\n}',
    );

    writeFileSync(
      join(dir, 'go.json'),
      '{\n  "name": "go",\n  "host": "h2",\n  "user": "u2",\n  "port": 0,\n  "key_path": "/k",\n  "docker_host": "tcp://x:2375"\n}',
    );
    const fromGo = store.get('go');
    expect(fromGo.keyPath).toBe('/k');
    expect(fromGo.dockerHost).toBe('tcp://x:2375');
    expect(store.list().map((c) => c.name)).toEqual(['go', 'prod']);

    writeFileSync(join(dir, 'broken.json'), '{not json');
    expect(() => store.get('broken')).toThrow(/^failed to parse config: /);
    expect(store.list()).toHaveLength(2);
  });

  it('Lists an empty store when the directory is missing', () => {
    expect(new RemoteStore(join(tempDir(), 'missing')).list()).toEqual([]);
  });

  it('Remove fails for an unknown remote', () => {
    expect(() => new RemoteStore(tempDir()).remove('nope')).toThrow(/^failed to remove remote: /);
  });

  it('Syncer builds the rsync arguments', () => {
    const syncer = new Syncer(new RemoteConfig({ name: 'p', host: 'h', user: 'u', keyPath: '/k' }));
    expect(syncer.sshCommand()).toBe('ssh -p 22 -i /k -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null');
    expect(syncer.rsyncArgs('/src', '/dst', { exclude: ['.git', '*.pyc'], delete: true, dryRun: true })).toEqual([
      '-avz',
      '--progress',
      '-e',
      'ssh -p 22 -i /k -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null',
      '--delete',
      '--exclude',
      '.git',
      '--exclude',
      '*.pyc',
      '--dry-run',
      '/src/',
      'u@h:/dst',
    ]);
    expect(syncer.rsyncArgs('/src/', '/dst').slice(-2)).toEqual(['/src/', 'u@h:/dst']);
  });

  it('RemoteManager builds the ssh arguments and docker host', () => {
    const manager = new RemoteManager();
    const config = new RemoteConfig({ name: 'p', host: 'h', user: 'u', port: 2222, keyPath: '/k' });
    expect(manager.sshArgs(config, 'echo ok', true)).toEqual([
      '-o',
      'ConnectTimeout=5',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=/dev/null',
      '-p',
      '2222',
      '-i',
      '/k',
      'u@h',
      'echo ok',
    ]);
    expect(manager.sshArgs(new RemoteConfig({ host: 'h', user: 'u' }), 'ls')).toEqual([
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=/dev/null',
      'u@h',
      'ls',
    ]);
    expect(manager.getDockerHost(config)).toBe('ssh://u@h');
    expect(manager.getDockerHost(new RemoteConfig({ host: 'h', user: 'u', dockerHost: 'tcp://h:2375' }))).toBe(
      'tcp://h:2375',
    );
  });
});
