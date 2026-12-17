import { describe, expect, it } from 'vitest';
import { CommandFactory } from 'nest-commander';
import { AppModule } from '@/app.module';
import { AppContext, newAppContext, newGlobalOptions } from '@/cli/app-context';
import { DrunRootCommand } from '@/cli/commands/root.command';
import { GLOBAL_FLAGS } from '@/cli/framework/drun-command';
import { getBuildInfo, getVersion } from '@/version';
import { runDrunInProcess } from '@test/support/cli';

/** Port of internal/cli/root_test.go. */
describe('root command', () => {
  it('is named drun and has subcommands', async () => {
    const app = await CommandFactory.createWithoutRunning(AppModule, { logger: false });
    try {
      const root = app.get(DrunRootCommand).cli;
      expect(root.name()).toBe('drun');
      expect(root.commands.length).toBeGreaterThan(0);
      expect(root.commands.map((command) => command.name())).toEqual(
        expect.arrayContaining(['run', 'build', 'init', 'snapshot', 'remote', 'lsp', 'pathmap', 'help']),
      );
    } finally {
      await app.close();
    }
  });

  it('prints the version', async () => {
    const result = await runDrunInProcess(['--version']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('drun');
    expect(result.stdout).toBe(`drun version ${getVersion()} (commit: none, built: unknown)\n`);
  });

  it('prints help with run and build', async () => {
    const result = await runDrunInProcess(['--help']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('drun');
    expect(result.stdout).toContain('run');
    expect(result.stdout).toContain('build');
    expect(result.stdout).toContain('Usage:\n  drun [command]\n');
    expect(result.stdout).toContain('Use "drun [command] --help" for more information about a command.');
  });

  it('prints help without arguments', async () => {
    const result = await runDrunInProcess([]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Available Commands:');
  });

  it('has the config, verbose and quiet global flags', () => {
    const names = GLOBAL_FLAGS.map((flag) => flag.name);
    expect(names).toEqual(expect.arrayContaining(['config', 'verbose', 'quiet']));
    expect(GLOBAL_FLAGS.find((flag) => flag.name === 'verbose')?.shorthand).toBe('v');
    expect(GLOBAL_FLAGS.find((flag) => flag.name === 'quiet')?.shorthand).toBe('q');
  });
});

describe('GlobalOptions', () => {
  it('creates options with empty defaults', () => {
    const opts = newGlobalOptions();
    expect(opts).toBeDefined();
    expect(opts.configPath).toBe('');
    expect(opts.verbose).toBe(false);
    expect(opts.quiet).toBe(false);
  });
});

describe('AppContext', () => {
  it('creates a context', () => {
    expect(newAppContext()).toBeInstanceOf(AppContext);
  });

  it('applies options', () => {
    const opts = newGlobalOptions();
    opts.verbose = true;
    const ctx = newAppContext().withOptions(opts);
    expect(ctx.options.verbose).toBe(true);
  });
});

describe('version', () => {
  it('has a version string', () => {
    expect(getVersion()).not.toBe('');
  });

  it('has build info', () => {
    expect(getBuildInfo().version).not.toBe('');
  });
});
