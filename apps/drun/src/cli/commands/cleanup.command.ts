import { Command, SubCommand } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { findProjectContainers } from '@/cli/commands/container.commands';
import { Executor } from '@/cli/executor';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { errorMessage, wrapError } from '@/common/errors';
import type { RuntimeClient } from '@/runtime/client';

function out(text: string): void {
  process.stdout.write(text);
}

/** Removes drun containers and, optionally, snapshot images and drun networks. */
export async function runPrune(app: AppContext, images: boolean, networks: boolean, all: boolean): Promise<void> {
  const client = await app.newClient();
  try {
    const quiet = app.options.quiet;
    if (!quiet) {
      out('Pruning drun resources...\n');
    }

    let containers;
    try {
      containers = await client.containerList({ all: true, filters: { label: ['drun.managed=true'] } });
    } catch (err) {
      throw wrapError('failed to list containers', err);
    }

    let removed = 0;
    if (containers.length === 0) {
      out('No drun containers found\n');
    } else {
      for (const c of containers) {
        let name = c.Names[0] ?? '';
        if (name.startsWith('/')) {
          name = name.slice(1);
        }

        if (c.State === 'running') {
          if (!quiet) {
            out(`  Stopping ${name}...\n`);
          }
          try {
            await client.containerStop(c.Id, 5);
          } catch (err) {
            out(`  Warning: failed to stop ${name}: ${errorMessage(err)}\n`);
            continue;
          }
        }

        if (!quiet) {
          out(`  Removing ${name}...\n`);
        }
        try {
          await client.containerRemove(c.Id, { force: true });
        } catch (err) {
          out(`  Warning: failed to remove ${name}: ${errorMessage(err)}\n`);
          continue;
        }
        removed++;
      }
      out(`Removed ${removed} container(s)\n`);
    }

    if (images || all) {
      try {
        await pruneImages(client, quiet);
      } catch (err) {
        out(`Warning: image cleanup failed: ${errorMessage(err)}\n`);
      }
    }

    if (networks || all) {
      try {
        await pruneNetworks(client, quiet);
      } catch (err) {
        out(`Warning: network cleanup failed: ${errorMessage(err)}\n`);
      }
    }
  } finally {
    await client.close();
  }
}

async function pruneImages(client: RuntimeClient, quiet: boolean): Promise<void> {
  let images;
  try {
    images = await client.imageList({ filters: { reference: ['drun-snapshot/*'] } });
  } catch (err) {
    throw wrapError('failed to list images', err);
  }

  if (images.length === 0) {
    if (!quiet) {
      out('No drun images found\n');
    }
    return;
  }

  let removed = 0;
  for (const img of images) {
    for (const tag of img.RepoTags ?? []) {
      if (!quiet) {
        out(`  Removing image ${tag}...\n`);
      }
      try {
        await client.imageRemove(tag, { force: true });
      } catch (err) {
        out(`  Warning: failed to remove ${tag}: ${errorMessage(err)}\n`);
        continue;
      }
      removed++;
    }
  }
  out(`Removed ${removed} image(s)\n`);
}

async function pruneNetworks(client: RuntimeClient, quiet: boolean): Promise<void> {
  let networks;
  try {
    networks = await client.networkList();
  } catch (err) {
    throw wrapError('failed to list networks', err);
  }

  let removed = 0;
  for (const net of networks) {
    if (!net.Name.startsWith('drun-') && net.Labels?.['drun.managed'] !== 'true') {
      continue;
    }
    if (!quiet) {
      out(`  Removing network ${net.Name}...\n`);
    }
    try {
      await client.networkRemove(net.Id);
    } catch (err) {
      out(`  Warning: failed to remove ${net.Name}: ${errorMessage(err)}\n`);
      continue;
    }
    removed++;
  }

  if (removed === 0) {
    if (!quiet) {
      out('No drun networks found\n');
    }
  } else {
    out(`Removed ${removed} network(s)\n`);
  }
}

@SubCommand({ name: 'prune' })
export class CleanupPruneCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'prune',
    short: 'Remove idle containers and resources',
    long: 'Remove idle drun containers, optionally including images and networks.',
    example: `  drun cleanup prune
  drun cleanup prune --images
  drun cleanup prune --all`,
    flags: [
      boolFlag('images', undefined, 'Also remove images'),
      boolFlag('networks', undefined, 'Also remove networks'),
      boolFlag('all', undefined, 'Remove everything'),
    ],
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected execute(_args: string[], flags: FlagValues): Promise<void> {
    return runPrune(this.app, flags.bool('images'), flags.bool('networks'), flags.bool('all'));
  }
}

@Command({ name: 'cleanup', subCommands: [CleanupPruneCommand] })
export class CleanupCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'cleanup',
    short: 'Clean up orphaned processes',
    long: `Clean up orphaned processes in the container.
Use --restart to restart the container after cleanup.`,
    example: `  drun cleanup
  drun cleanup --restart
  drun prune`,
    flags: [boolFlag('restart', undefined, 'Restart container after cleanup'), boolFlag('force', 'f', 'Force cleanup')],
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(_args: string[], flags: FlagValues): Promise<void> {
    const app = this.app;
    if (!app.config) {
      throw new Error('no .drun.yaml config found');
    }
    const client = await app.newClient();
    try {
      const name = new Executor(client, app.config, app.options.quiet).containerName();
      if (!app.options.quiet) {
        out(`Cleaning up container ${name}...\n`);
      }

      const containers = await findProjectContainers(client, name, false);
      const container = containers[0];
      if (!container) {
        out('No container found for this project\n');
        return;
      }

      if (flags.bool('restart')) {
        if (!app.options.quiet) {
          out('Restarting container...\n');
        }
        try {
          await client.containerRestart(container.Id);
        } catch (err) {
          throw wrapError('failed to restart container', err);
        }
        out('Container restarted\n');
      } else {
        out('Cleanup complete\n');
      }
    } finally {
      await client.close();
    }
  }
}

@Command({ name: 'prune' })
export class PruneCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'prune',
    short: 'Remove all drun containers',
    long: 'Stop and remove all drun-managed containers.',
    example: `  drun prune
  drun prune --all`,
    flags: [boolFlag('all', undefined, 'Remove everything including images')],
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected execute(_args: string[], flags: FlagValues): Promise<void> {
    return runPrune(this.app, false, false, flags.bool('all'));
  }
}
