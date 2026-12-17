import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DepsConfig,
  DepsManager,
  DepsState,
  loadDepsState,
  validateDepsConfig,
  type DepsSyncResult,
} from '@/container/deps';
import { tempDir } from '@test/support/testutil';

describe('DepsManager', () => {
  it('TestDepsManagerNew', () => {
    expect(new DepsManager(null)).toBeDefined();
  });

  it.each([
    ['valid config', new DepsConfig({ command: 'go mod download', triggers: ['go.mod', 'go.sum'] }), false],
    ['empty command', new DepsConfig({ command: '', triggers: ['go.mod'] }), true],
    ['nil config', null, true],
  ] as const)('TestDepsConfigValidate %s', (_name, cfg, wantErr) => {
    if (wantErr) {
      expect(() => validateDepsConfig(cfg)).toThrow();
    } else {
      expect(() => validateDepsConfig(cfg)).not.toThrow();
    }
  });

  it('TestDepsHashCompute', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'go.mod'), 'module test\n\ngo 1.22\n');
    writeFileSync(join(dir, 'go.sum'), 'github.com/test/pkg v1.0.0 h1:abc123\n');

    const hash = new DepsManager(null).computeHash(
      dir,
      new DepsConfig({ command: 'go mod download', triggers: ['go.mod', 'go.sum'] }),
    );
    expect(hash).toHaveLength(64);
  });

  it('TestDepsHashDeterministic', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'go.mod'), 'module test\n');
    const dm = new DepsManager(null);
    const cfg = new DepsConfig({ command: 'go mod download', triggers: ['go.mod'] });
    expect(dm.computeHash(dir, cfg)).toBe(dm.computeHash(dir, cfg));
  });

  it('TestDepsHashChanges', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'go.mod'), 'module test\n');
    const dm = new DepsManager(null);
    const cfg = new DepsConfig({ command: 'go mod download', triggers: ['go.mod'] });

    const hash1 = dm.computeHash(dir, cfg);
    writeFileSync(join(dir, 'go.mod'), 'module test\n\nrequire foo v1.0\n');
    expect(dm.computeHash(dir, cfg)).not.toBe(hash1);
  });

  it('TestDepsHashMissingFile', () => {
    const hash = new DepsManager(null).computeHash(
      tempDir(),
      new DepsConfig({ command: 'go mod download', triggers: ['nonexistent.txt'] }),
    );
    expect(hash).not.toBe('');
  });

  it('TestDepsHashGlobPattern', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'go.mod'), 'module test\n');
    writeFileSync(join(dir, 'go.sum'), 'checksum\n');
    const dm = new DepsManager(null);

    const globHash = dm.computeHash(dir, new DepsConfig({ command: 'go mod download', triggers: ['go.*'] }));
    expect(globHash).not.toBe('');
    // The glob expands to the same files as listing them explicitly.
    const listedHash = dm.computeHash(
      dir,
      new DepsConfig({ command: 'go mod download', triggers: ['go.mod', 'go.sum'] }),
    );
    expect(globHash).toBe(listedHash);
  });

  it('TestDepsChanged', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'go.mod'), 'module test\n');
    const dm = new DepsManager(null);
    const cfg = new DepsConfig({ command: 'go mod download', triggers: ['go.mod'] });

    expect(dm.needsSync('container1', dir, cfg)).toBe(true);

    dm.state.setHash('container1', dm.computeHash(dir, cfg));
    expect(dm.needsSync('container1', dir, cfg)).toBe(false);

    writeFileSync(join(dir, 'go.mod'), 'module test\nrequire foo v1.0\n');
    expect(dm.needsSync('container1', dir, cfg)).toBe(true);
  });

  it('TestDepsSkip', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'go.mod'), 'module test\n');
    const dm = new DepsManager(null);
    const cfg = new DepsConfig({ command: 'go mod download', triggers: ['go.mod'] });

    dm.state.setHash('container1', dm.computeHash(dir, cfg));
    expect(dm.needsSync('container1', dir, cfg)).toBe(false);
  });

  it('skips a sync whose hash is unchanged without running anything', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'go.mod'), 'module test\n');
    const fakeClient = {
      execCreate: () => Promise.reject(new Error('must not run')),
      execAttach: () => Promise.reject(new Error('must not run')),
      execInspect: () => Promise.reject(new Error('must not run')),
    };
    const dm = new DepsManager(fakeClient);
    const cfg = new DepsConfig({ command: 'go mod download', triggers: ['go.mod'] });
    dm.updateHash('container1', dir, cfg);

    const result = await dm.sync('container1', dir, cfg);
    expect(result.success).toBe(true);
    expect(result.output).toBe('dependencies unchanged, skipping sync');
  });

  it('fails a sync without a Docker client', async () => {
    await expect(new DepsManager(null).sync('c', tempDir(), new DepsConfig({ command: 'x' }))).rejects.toThrow(
      'no Docker client available',
    );
  });

  it('TestDepsSyncResultSuccess', () => {
    const result: DepsSyncResult = { success: true, exitCode: 0, output: 'go: downloading...' };
    expect(result.success).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('TestDepsSyncResultFailure', () => {
    const result: DepsSyncResult = {
      success: false,
      exitCode: 1,
      output: 'error: network unreachable',
      error: 'network error',
    };
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.error).not.toBe('');
  });
});

describe('DepsState', () => {
  it('TestDepsStateNew', () => {
    const state = new DepsState();
    expect(state.hashes.size).toBe(0);
  });

  it('TestDepsStateGetSet', () => {
    const state = new DepsState();
    state.setHash('container1', 'abc123');
    expect(state.getHash('container1')).toEqual({ hash: 'abc123', ok: true });
  });

  it('TestDepsStateGetMissing', () => {
    expect(new DepsState().getHash('nonexistent')).toEqual({ hash: '', ok: false });
  });

  it('TestDepsStatePersistence', () => {
    const stateFile = join(tempDir(), 'deps-state.json');
    const state = new DepsState();
    state.setHash('container1', 'hash1');
    state.setHash('container2', 'hash2');
    state.save(stateFile);

    const loaded = loadDepsState(stateFile);
    expect(loaded.getHash('container1')).toEqual({ hash: 'hash1', ok: true });
    expect(loaded.getHash('container2')).toEqual({ hash: 'hash2', ok: true });
  });

  it('TestDepsStateLoadMissing', () => {
    const state = loadDepsState(join(tempDir(), 'nonexistent', 'path', 'state.json'));
    expect(state.hashes.size).toBe(0);
  });

  it('saves the Go JSON shape', () => {
    const state = new DepsState();
    state.setHash('c1', 'h1');
    expect(JSON.parse(JSON.stringify(state))).toEqual({ hashes: { c1: 'h1' } });
  });
});

describe('DepsConfig', () => {
  it('TestDepsConfigCopy', () => {
    const cfg = new DepsConfig({
      command: 'go mod download',
      triggers: ['go.mod', 'go.sum'],
      workingDir: '/workspace',
    });
    const copied = cfg.copy();
    expect(copied.command).toBe(cfg.command);
    expect(copied.triggers).toEqual(cfg.triggers);
    expect(copied.workingDir).toBe(cfg.workingDir);

    copied.command = 'npm install';
    copied.triggers.push('package.json');
    expect(cfg.command).not.toBe(copied.command);
    expect(cfg.triggers).toEqual(['go.mod', 'go.sum']);
  });
});
