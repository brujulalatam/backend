import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { Loader, withConfigPath, withEnvLookup } from '@/config/loader';
import { setEnv, tempDir, tempFileInDir, unsetEnv } from '@test/support/testutil';

describe('Loader', () => {
  it('loads .drun.yaml', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.drun.yaml', '\nimage: "alpine:latest"\nworkdir: "/app"\n');
    const cfg = new Loader(dir).load();
    expect(cfg.image).toBe('alpine:latest');
    expect(cfg.workdir).toBe('/app');
  });

  it('loads .drun.yml', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.drun.yml', '\nimage: "alpine:latest"\n');
    expect(new Loader(dir).load().image).toBe('alpine:latest');
  });

  it('applies the detected preset', () => {
    const dir = tempDir();
    tempFileInDir(dir, 'go.mod', 'module test\n\ngo 1.22\n');
    const cfg = new Loader(dir).load();
    expect(cfg.image).toBe('golang:1.22');
    expect(cfg.presetName).toBe('go');
  });

  it('substitutes environment variables in env', () => {
    const dir = tempDir();
    tempFileInDir(
      dir,
      '.drun.yaml',
      '\nimage: "golang:1.22"\nenv:\n  - "TEST_VAR=${TEST_VALUE}"\n  - "HOME_PATH=${HOME}/path"\n',
    );
    setEnv('TEST_VALUE', 'hello');
    // HOME is not always defined on Windows; pin it so the expansion is deterministic.
    setEnv('HOME', homedir());
    const cfg = new Loader(dir).load();
    expect(cfg.env).toContain('TEST_VAR=hello');
    expect(cfg.env).toContain(`HOME_PATH=${homedir()}/path`);
  });

  it('lets the project config override the preset', () => {
    const dir = tempDir();
    tempFileInDir(dir, 'go.mod', 'module test');
    tempFileInDir(dir, '.drun.yaml', '\nimage: "golang:1.21"\n');
    expect(new Loader(dir).load().image).toBe('golang:1.21');
  });

  it('returns defaults without a config file', () => {
    const cfg = new Loader(tempDir()).load();
    expect(cfg).toBeDefined();
    expect(cfg.workdir).toBe('/workspace');
  });

  it('fails on invalid YAML', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.drun.yaml', '\nimage: [invalid yaml\n');
    expect(() => new Loader(dir).load()).toThrow(/failed to load project config: failed to parse YAML/);
  });

  it('loads an explicit config path', () => {
    const dir = tempDir();
    const configPath = tempFileInDir(dir, 'custom.yaml', '\nimage: "custom:latest"\n');
    expect(new Loader(dir, withConfigPath(configPath)).load().image).toBe('custom:latest');
  });

  it('substitutes environment variables in mount sources', () => {
    const dir = tempDir();
    tempFileInDir(
      dir,
      '.drun.yaml',
      '\nimage: "alpine:latest"\nmounts:\n  - source: "${HOME}/.cache"\n    target: "/cache"\n',
    );
    setEnv('HOME', homedir());
    expect(new Loader(dir).load().mounts[0]?.source).toBe(`${homedir()}/.cache`);
  });

  it('substitutes environment variables in the image', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.drun.yaml', '\nimage: "golang:${GO_VERSION}"\n');
    setEnv('GO_VERSION', '1.22');
    expect(new Loader(dir).load().image).toBe('golang:1.22');
  });

  it('leaves undefined variables as they are', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.drun.yaml', '\nimage: "alpine:latest"\nenv:\n  - "UNDEFINED=${UNDEFINED_VAR}"\n');
    unsetEnv('UNDEFINED_VAR');
    expect(new Loader(dir).load().env).toContain('UNDEFINED=${UNDEFINED_VAR}');
  });

  it('merges the preset and the project config', () => {
    const dir = tempDir();
    tempFileInDir(dir, 'go.mod', 'module test');
    tempFileInDir(dir, '.drun.yaml', '\nports:\n  - "8080:8080"\nenv:\n  - "DEBUG=true"\n');
    const cfg = new Loader(dir).load();
    expect(cfg.image).toBe('golang:1.22');
    expect(cfg.ports).toContain('8080:8080');
    expect(cfg.env).toContain('DEBUG=true');
  });

  it('records the project directory', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.drun.yaml', '\nimage: "alpine:latest"\n');
    expect(new Loader(dir).load().projectDir).toBe(dir);
  });

  it('uses a custom env lookup', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.drun.yaml', '\nimage: "node:${V}"\n');
    const cfg = new Loader(
      dir,
      withEnvLookup((name) => (name === 'V' ? '22' : undefined)),
    ).load();
    expect(cfg.image).toBe('node:22');
  });

  it('decodes the documented YAML fields', () => {
    const dir = tempDir();
    tempFileInDir(
      dir,
      '.drun.yaml',
      [
        'image: alpine:3.20',
        'workdir: /src',
        'mounts:',
        '  - source: .',
        '    target: /src',
        '    readonly: true',
        'network:',
        '  mode: bridge',
        '  join: [backend]',
        'ports: [8080, "9090:90/udp"]',
        'env: [A=1]',
        'resources: { memory: 2g, cpus: 1.5, pids: 64 }',
        'process: { init: false, kill_on_exit: false, grace_period: 2s }',
        'isolation: { mode: shared, shared_cache: false }',
        'idle_timeout: 1h',
        'scripts:',
        '  test: { command: make test, description: Run tests, env: [CI=1] }',
        '  all: { composite: [test] }',
        'sandbox: { enabled: yes, readonly_root: true, mount_mode: ro }',
        'watch_files: [go.mod]',
        'dev:',
        '  lsp: { name: gopls, command: gopls serve, port: 4389 }',
        '  dap: { name: dlv, port: 4711 }',
      ].join('\n'),
    );
    const cfg = new Loader(dir).load();
    expect(cfg.image).toBe('alpine:3.20');
    expect(cfg.workdir).toBe('/src');
    expect(cfg.mounts).toEqual([{ source: '.', target: '/src', readOnly: true }]);
    expect(cfg.network?.join).toEqual(['backend']);
    expect(cfg.ports).toEqual(['8080', '9090:90/udp']);
    expect(cfg.resources).toEqual({ memory: '2g', cpus: '1.5', pids: 64 });
    expect(cfg.process).toEqual({ init: false, killOnExit: false, gracePeriod: '2s' });
    expect(cfg.isolation).toEqual({ mode: 'shared', sharedCache: false });
    expect(cfg.idleTimeout).toBe('1h');
    expect(cfg.scripts.test?.command).toBe('make test');
    expect(cfg.scripts.test?.env).toEqual(['CI=1']);
    expect(cfg.scripts.all?.composite).toEqual(['test']);
    expect(cfg.sandbox).toEqual({ enabled: true, readOnlyRoot: true, mountMode: 'ro' });
    expect(cfg.watchFiles).toEqual(['go.mod']);
    expect(cfg.dev?.lsp).toEqual({ name: 'gopls', command: 'gopls serve', port: 4389 });
    expect(cfg.dev?.dap).toEqual({ name: 'dlv', port: 4711 });
  });

  it('reports YAML type mismatches', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.drun.yaml', 'image: [a, b]\nports: 8080\n');
    expect(() => new Loader(dir).load()).toThrow(/cannot unmarshal !!seq into string/);
  });
});
