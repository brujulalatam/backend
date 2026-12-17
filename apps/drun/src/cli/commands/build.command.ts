import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { Executor } from '@/cli/executor';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { wrapError } from '@/common/errors';
import type { Config } from '@/config/config';

function out(text: string): void {
  process.stdout.write(text);
}

@Command({ name: 'build' })
export class BuildCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'build',
    short: 'Build the container environment',
    long: `Build or rebuild the container environment based on .drun.yaml.
This pulls the image, creates the container, and runs setup commands.`,
    example: `  drun build
  drun build --rebuild
  drun build --dry-run`,
    flags: [
      boolFlag('dry-run', undefined, 'Show what would be built'),
      boolFlag('rebuild', undefined, 'Force rebuild'),
      boolFlag('no-cache', undefined, 'Disable Docker build cache'),
    ],
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(_args: string[], flags: FlagValues): Promise<void> {
    const app = this.app;
    const cfg = app.config;
    if (!cfg) {
      throw new Error('no .drun.yaml config found');
    }

    if (flags.bool('dry-run')) {
      printDryRun(cfg);
      return;
    }

    const client = await app.newClient();
    try {
      const executor = new Executor(client, cfg, app.options.quiet);

      if (flags.bool('rebuild')) {
        const name = executor.containerName();
        if (!app.options.quiet) {
          out(`Removing existing container ${name}...\n`);
        }
        const containerId = await executor.getOrCreateContainer().catch(() => '');
        if (containerId !== '') {
          await executor.stopContainer(containerId).catch(() => undefined);
          await executor.removeContainer(containerId).catch(() => undefined);
        }
      }

      if (!app.options.quiet) {
        out('Checking image...\n');
      }
      await executor.ensureImage();

      if (!app.options.quiet) {
        out('Setting up container...\n');
      }
      const containerId = await executor.getOrCreateContainer();

      try {
        await executor.runSetup(containerId);
      } catch (err) {
        throw wrapError('setup failed', err);
      }

      if (!app.options.quiet) {
        out('Build complete\n');
      }
    } finally {
      await client.close();
    }
  }
}

/** `drun build --dry-run`. */
export function printDryRun(cfg: Config): void {
  out('Build configuration (dry run):\n');
  out('\n');
  out(`Image: ${cfg.image}\n`);
  out(`Workdir: ${cfg.workdir}\n`);

  if (cfg.mounts.length > 0) {
    out('\nMounts:\n');
    for (const m of cfg.mounts) {
      out(`  ${m.source} -> ${m.target}\n`);
    }
  }

  if (cfg.ports.length > 0) {
    out('\nPorts:\n');
    for (const p of cfg.ports) {
      out(`  ${p}\n`);
    }
  }

  if (cfg.env.length > 0) {
    out('\nEnvironment:\n');
    for (const e of cfg.env) {
      out(`  ${e}\n`);
    }
  }

  if (cfg.setup) {
    if (cfg.setup.packages.length > 0) {
      out('\nPackages to install:\n');
      for (const p of cfg.setup.packages) {
        out(`  ${p}\n`);
      }
    }
    if (cfg.setup.run.length > 0) {
      out('\nSetup commands:\n');
      for (const r of cfg.setup.run) {
        out(`  ${r}\n`);
      }
    }
    if (cfg.setup.deps && cfg.setup.deps.command !== '') {
      out(`\nDeps command: ${cfg.setup.deps.command}\n`);
      if (cfg.setup.deps.triggers.length > 0) {
        out('Triggers:\n');
        for (const t of cfg.setup.deps.triggers) {
          out(`  ${t}\n`);
        }
      }
    }
  }
}
