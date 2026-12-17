import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatSize, loadedImageReference, snapshotImageName } from '@/cli/commands/snapshot.command';
import { joinArgs } from '@/cli/commands/remote.command';
import { commandSuggestions } from '@/cli/framework/errors';
import { runDrunInProcess } from '@test/support/cli';
import { tempDir, writeFile } from '@test/support/testutil';

const example = (name: string): string => fileURLToPath(new URL(`../../examples/${name}`, import.meta.url));

describe('CLI errors (cobra messages and exit codes)', () => {
  it('suggests a close command for a typo', async () => {
    const result = await runDrunInProcess(['bild']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('Error: unknown command "bild" for "drun"\n\nDid you mean this?\n\tbuild\n\n');
  });

  it('reports unknown flags', async () => {
    expect((await runDrunInProcess(['--foo'])).stderr).toBe('Error: unknown flag: --foo\n');
    expect((await runDrunInProcess(['stop', '-x'])).stderr).toBe("Error: unknown shorthand flag: 'x' in -x\n");
  });

  it('reports missing flag values', async () => {
    const result = await runDrunInProcess(['build', '--image']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('Error: flag needs an argument: --image\n');
  });

  it('validates positional arguments', async () => {
    const result = await runDrunInProcess(['snapshot', 'create']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('Error: accepts 1 arg(s), received 0\n');
  });

  it('rejects a non-numeric int flag like pflag', async () => {
    const result = await runDrunInProcess(['remote', 'add', 'a', 'b', '--port', 'x']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(
      'Error: invalid argument "x" for "-p, --port" flag: strconv.ParseInt: parsing "x": invalid syntax\n',
    );
  });

  it('prints help for group commands', async () => {
    const result = await runDrunInProcess(['snapshot']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage:\n  drun snapshot [command]\n');
    expect(result.stdout).toContain('Global Flags:');
  });

  it('shows aliases and examples in command help', async () => {
    const list = await runDrunInProcess(['snapshot', 'list', '--help']);
    expect(list.stdout).toContain('Aliases:\n  list, ls\n');
    const run = await runDrunInProcess(['help', 'run']);
    expect(run.stdout).toContain('Usage:\n  drun run [flags] [command] [args...]\n');
    expect(run.stdout).toContain('Examples:\n  drun run go test ./...\n');
  });

  it('reports an unknown help topic', async () => {
    const result = await runDrunInProcess(['help', 'nope']);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Unknown help topic [`nope`]');
  });

  it('builds suggestions from names and prefixes', async () => {
    const result = await runDrunInProcess(['snapshto']);
    expect(result.stderr).toContain('\tsnapshot\n');
    expect(typeof commandSuggestions).toBe('function');
  });
});

describe('drun build --dry-run', () => {
  it('prints the resolved configuration of an example', async () => {
    const result = await runDrunInProcess(['build', '--dry-run'], example('flask-api'));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Build configuration (dry run):\n\nImage: python:3.12-slim\nWorkdir: /workspace\n');
    expect(result.stdout).toContain('Ports:\n  5000:5000\n');
    expect(result.stdout).toContain('Deps command: pip install -r requirements.txt\n');
  });

  it('loads the project given by --config from another directory', async () => {
    const result = await runDrunInProcess(['build', '--dry-run', '--config', example('c')], tempDir());
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Image: gcc:13\n');
    expect(result.stdout).toContain('Packages to install:\n  make\n');
  });

  it('ignores an invalid project config unless --config names it (like Go)', async () => {
    const dir = tempDir();
    writeFile(join(dir, '.drun.yaml'), 'image: alpine\ndockerfile: Dockerfile\ndockerfile_inline: "FROM alpine"\n');
    const implicit = await runDrunInProcess(['build', '--dry-run'], dir);
    expect(implicit.exitCode).toBe(1);
    expect(implicit.stderr).toBe('Error: no .drun.yaml config found\n');
    const explicit = await runDrunInProcess(['build', '--dry-run', '--config', join(dir, '.drun.yaml')], dir);
    expect(explicit.exitCode).toBe(1);
    expect(explicit.stderr).toBe(
      'Error: failed to load config: config error in dockerfile/dockerfile_inline/setup: ' +
        'options are mutually exclusive - only one can be specified\n',
    );
  });
});

describe('drun scripts', () => {
  it('lists the scripts of an example', async () => {
    const result = await runDrunInProcess(['scripts'], example('flask-api'));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Available scripts:\n');
    expect(result.stdout).toContain('  dev    Run development server\n');
  });

  it('registers scripts as top-level commands', async () => {
    const result = await runDrunInProcess(['--help'], example('flask-api'));
    expect(result.stdout).toMatch(/\n {2}lint +/);
  });
});

describe('drun init', () => {
  it('detects the project type and writes .drun.yaml', async () => {
    const dir = tempDir();
    writeFile(join(dir, 'go.mod'), 'module x\n');
    const result = await runDrunInProcess(['init'], dir);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Detected project type: go\n');
    expect(existsSync(join(dir, '.drun.yaml'))).toBe(true);
    expect(readFileSync(join(dir, '.drun.yaml'), 'utf8')).toContain('golang');
  });

  it('refuses to overwrite without --force', async () => {
    const dir = tempDir();
    writeFile(join(dir, '.drun.yaml'), 'image: alpine\n');
    const refused = await runDrunInProcess(['init'], dir);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toBe('Error: .drun.yaml already exists (use --force to overwrite)\n');
    const forced = await runDrunInProcess(['init', '--force'], dir);
    expect(forced.exitCode).toBe(0);
  });
});

describe('drun pathmap and lsp (no Docker needed)', () => {
  it('maps container paths to the host and back', async () => {
    const dir = example('flask-api');
    const toHost = await runDrunInProcess(['pathmap', '/workspace/app.py'], dir);
    expect(toHost.exitCode).toBe(0);
    expect(toHost.stdout.trim()).toBe(join(dir, 'app.py'));
    const toContainer = await runDrunInProcess(['pathmap', '--reverse', join(dir, 'app.py')], dir);
    expect(toContainer.stdout.trim()).toBe('/workspace/app.py');
    const json = await runDrunInProcess(['pathmap', '--json', '/workspace/app.py'], dir);
    expect(JSON.parse(json.stdout)).toEqual({ container: '/workspace/app.py', host: join(dir, 'app.py') });
  });

  it('prints the configured LSP services as JSON', async () => {
    const result = await runDrunInProcess(['lsp', 'status'], example('flask-api'));
    expect(result.exitCode).toBe(0);
    const services = JSON.parse(result.stdout) as { server: string; port: number; status: string }[];
    expect(services[0]).toMatchObject({ server: 'pylsp', port: 5678, status: 'configured' });
  });
});

describe('command helpers', () => {
  it('formats sizes like Go formatSize', () => {
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(1024 * 1024)).toBe('1.0 MB');
    expect(formatSize(2 * 1024 * 1024 * 1024)).toBe('2.0 GB');
  });

  it('names snapshot images', () => {
    expect(snapshotImageName('drun-app', 'snap1')).toBe('drun-snapshot/drun-app:snap1');
  });

  it('reads the loaded image from a docker load response', () => {
    expect(loadedImageReference('{"stream":"Loaded image: drun-snapshot/drun-app:s1\\n"}\r\n')).toBe(
      'drun-snapshot/drun-app:s1',
    );
    expect(loadedImageReference('{"stream":"Loaded image ID: sha256:0e337abc\\n"}')).toBe('sha256:0e337abc');
    expect(loadedImageReference('')).toBe('');
  });

  it('quotes remote arguments with spaces', () => {
    expect(joinArgs(['go', 'test', './...'])).toBe('go test ./...');
    expect(joinArgs(['echo', 'hello world'])).toBe("echo 'hello world'");
  });
});
