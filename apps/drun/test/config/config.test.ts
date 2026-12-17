import { describe, expect, it } from 'vitest';
import { Config, newConfig, type MountConfig } from '@/config/config';
import { ConfigError } from '@/config/errors';
import { NetworkConfig } from '@/config/network';
import { SetupConfig } from '@/config/setup';

describe('Config', () => {
  it('defaults', () => {
    const cfg = newConfig();
    expect(cfg.workdir).toBe('/workspace');
    expect(cfg.process).toBeDefined();
    expect(cfg.process?.init).toBe(true);
    expect(cfg.process?.killOnExit).toBe(true);
    expect(cfg.process?.gracePeriod).toBe('5s');
    expect(cfg.process?.cleanupOrphans).toBe(true);
    expect(cfg.process?.orphanTimeout).toBe('30s');
    expect(cfg.isolation).toBeDefined();
    expect(cfg.isolation?.mode).toBe('branch');
    expect(cfg.isolation?.sharedCache).toBe(true);
    expect(cfg.idleTimeout).toBe('30m');
  });

  it('validates a minimal config', () => {
    const cfg = new Config({ image: 'golang:1.22' });
    cfg.applyDefaults();
    expect(() => cfg.validate()).not.toThrow();
  });

  it('validates a full config', () => {
    const cfg = new Config({
      image: 'golang:1.22',
      workdir: '/app',
      setup: new SetupConfig({ packages: ['git', 'make'], run: ['go install something'] }),
      network: new NetworkConfig({ mode: 'bridge', join: ['mynet'] }),
      ports: ['8080:8080', '9090:9090'],
      env: ['DEBUG=true'],
    });
    cfg.applyDefaults();
    expect(() => cfg.validate()).not.toThrow();
  });

  it('rejects dockerfile together with setup', () => {
    const cfg = new Config({
      image: 'golang:1.22',
      dockerfile: './Dockerfile',
      setup: new SetupConfig({ packages: ['git'] }),
    });
    expect(() => cfg.validate()).toThrow(/mutually exclusive/);
  });

  it('rejects dockerfile_inline together with setup', () => {
    const cfg = new Config({
      image: 'golang:1.22',
      dockerfileInline: 'FROM golang:1.22',
      setup: new SetupConfig({ packages: ['git'] }),
    });
    expect(() => cfg.validate()).toThrow();
  });

  it('rejects dockerfile together with dockerfile_inline', () => {
    const cfg = new Config({ image: 'golang:1.22', dockerfile: './Dockerfile', dockerfileInline: 'FROM golang:1.22' });
    expect(() => cfg.validate()).toThrow();
  });

  it('rejects an invalid network mode', () => {
    const cfg = new Config({ image: 'golang:1.22', network: new NetworkConfig({ mode: 'invalid' }) });
    expect(() => cfg.validate()).toThrow(/network\.mode/);
  });

  it('rejects an invalid port format', () => {
    const cfg = new Config({ image: 'golang:1.22', ports: ['invalid-port'] });
    expect(() => cfg.validate()).toThrow(/ports/);
  });

  it('rejects an invalid duration', () => {
    const cfg = new Config({ image: 'golang:1.22', idleTimeout: 'invalid-duration' });
    expect(() => cfg.validate()).toThrow(/idle_timeout/);
  });

  it('hashes deterministically to 16 characters', () => {
    const cfg = new Config({
      image: 'golang:1.22',
      workdir: '/workspace',
      setup: new SetupConfig({ packages: ['git', 'make'] }),
    });
    const hash1 = cfg.hash();
    const hash2 = cfg.hash();
    expect(hash1).toBe(hash2);
    expect(hash1).toHaveLength(16);
  });

  it('changes the hash with image and workdir', () => {
    const cfg1 = new Config({ image: 'golang:1.22', workdir: '/workspace' });
    const cfg2 = new Config({ image: 'golang:1.23', workdir: '/workspace' });
    expect(cfg1.hash()).not.toBe(cfg2.hash());
    const cfg3 = new Config({ image: 'golang:1.22', workdir: '/app' });
    expect(cfg1.hash()).not.toBe(cfg3.hash());
  });

  it('ignores env and ports in the hash', () => {
    const cfg1 = new Config({ image: 'golang:1.22', workdir: '/workspace', env: ['DEBUG=true'], ports: ['8080:8080'] });
    const cfg2 = new Config({
      image: 'golang:1.22',
      workdir: '/workspace',
      env: ['DEBUG=false'],
      ports: ['9090:9090'],
    });
    expect(cfg1.hash()).toBe(cfg2.hash());
  });

  it('applies defaults', () => {
    const cfg = new Config({ image: 'golang:1.22' });
    cfg.applyDefaults();
    expect(cfg.workdir).toBe('/workspace');
    expect(cfg.process).toBeDefined();
    expect(cfg.isolation).toBeDefined();
    expect(cfg.network).toBeDefined();
    expect(cfg.network?.mode).toBe('bridge');
  });

  it('keeps existing values when applying defaults', () => {
    const cfg = new Config({ image: 'golang:1.22', workdir: '/custom', process: { init: false, gracePeriod: '10s' } });
    cfg.applyDefaults();
    expect(cfg.workdir).toBe('/custom');
    expect(cfg.process?.init).toBe(false);
    expect(cfg.process?.gracePeriod).toBe('10s');
  });

  it('formats ConfigError', () => {
    const err = new ConfigError('network.mode', 'invalid mode');
    expect(err.message).toContain('network.mode');
    expect(err.message).toContain('invalid mode');
    expect(err.message).toBe('config error in network.mode: invalid mode');
  });

  it('holds mount values', () => {
    const mount: MountConfig = { source: '/Users/dev/project', target: '/workspace' };
    expect(mount.source).toBe('/Users/dev/project');
    expect(mount.target).toBe('/workspace');
  });

  it('accepts resource limits', () => {
    const cfg = new Config({ image: 'golang:1.22', resources: { memory: '4g', cpus: '4', pids: 100 } });
    cfg.applyDefaults();
    expect(() => cfg.validate()).not.toThrow();
    expect(cfg.resources?.memory).toBe('4g');
    expect(cfg.resources?.cpus).toBe('4');
    expect(cfg.resources?.pids).toBe(100);
  });

  it('accepts sandbox settings', () => {
    const cfg = new Config({
      image: 'golang:1.22',
      sandbox: {
        enabled: true,
        network: false,
        readOnlyRoot: true,
        mountMode: 'ro',
        seccompProfile: 'strict',
        timeout: '30s',
      },
    });
    cfg.applyDefaults();
    expect(() => cfg.validate()).not.toThrow();
    expect(cfg.sandbox?.enabled).toBe(true);
    expect(cfg.sandbox?.network).toBe(false);
    expect(cfg.sandbox?.readOnlyRoot).toBe(true);
  });
});
