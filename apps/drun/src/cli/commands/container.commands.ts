import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { Executor } from '@/cli/executor';
import { DrunCommand } from '@/cli/framework/drun-command';
import type { CommandSpec } from '@/cli/framework/types';
import { wrapError } from '@/common/errors';
import type { RuntimeClient } from '@/runtime/client';
import type { ContainerSummary } from '@/runtime/docker-client';

function out(text: string): void {
  process.stdout.write(text);
}

/** Containers whose name matches the project's container name (Docker `name` filter). */
export async function findProjectContainers(
  client: RuntimeClient,
  name: string,
  all = true,
  signal?: AbortSignal,
): Promise<ContainerSummary[]> {
  try {
    return await client.containerList({ all, filters: { name: [name] } }, signal);
  } catch (err) {
    throw wrapError('failed to list containers', err);
  }
}

@Command({ name: 'diff' })
export class DiffCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'diff',
    short: 'Show drift from baseline',
    long: 'Show differences between the current container state and the baseline.',
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(): Promise<void> {
    const app = this.app;
    if (!app.config) {
      throw new Error('no .drun.yaml config found');
    }
    const client = await app.newClient();
    try {
      const name = new Executor(client, app.config, app.options.quiet).containerName();
      const containers = await findProjectContainers(client, name);
      const container = containers[0];
      if (!container) {
        throw new Error('no container found for this project');
      }

      if (!app.options.quiet) {
        out('Checking for drift from baseline...\n');
      }

      let changes;
      try {
        changes = await client.containerDiff(container.Id);
      } catch (err) {
        throw wrapError('failed to get diff', err);
      }

      if (changes.length === 0) {
        out('No drift detected\n');
        return;
      }

      const added: string[] = [];
      const modified: string[] = [];
      const deleted: string[] = [];
      for (const change of changes) {
        if (change.Kind === 0) {
          modified.push(change.Path);
        } else if (change.Kind === 1) {
          added.push(change.Path);
        } else if (change.Kind === 2) {
          deleted.push(change.Path);
        }
      }

      out(`Filesystem changes (${changes.length} total):\n`);
      if (added.length > 0) {
        out(`\nAdded (${added.length}):\n`);
        added.forEach((p) => out(`  A ${p}\n`));
      }
      if (modified.length > 0) {
        out(`\nModified (${modified.length}):\n`);
        modified.forEach((p) => out(`  M ${p}\n`));
      }
      if (deleted.length > 0) {
        out(`\nDeleted (${deleted.length}):\n`);
        deleted.forEach((p) => out(`  D ${p}\n`));
      }
    } finally {
      await client.close();
    }
  }
}

@Command({ name: 'stop' })
export class StopCommand extends DrunCommand {
  protected readonly spec: CommandSpec = { use: 'stop', short: 'Stop the project container' };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(): Promise<void> {
    const app = this.app;
    const client = await app.newClient();
    try {
      if (!app.config) {
        throw new Error('no .drun.yaml config found');
      }
      const name = new Executor(client, app.config, app.options.quiet).containerName();
      if (!app.options.quiet) {
        out(`Stopping container ${name}...\n`);
      }

      const containers = await findProjectContainers(client, name);
      const container = containers[0];
      if (!container) {
        out('No container found for this project\n');
        return;
      }

      if (container.State === 'running') {
        try {
          await client.containerStop(container.Id, 10);
        } catch (err) {
          throw wrapError('failed to stop container', err);
        }
        out(`Container ${name} stopped\n`);
      } else {
        out(`Container ${name} is not running (state: ${container.State})\n`);
      }
    } finally {
      await client.close();
    }
  }
}

@Command({ name: 'status' })
export class StatusCommand extends DrunCommand {
  protected readonly spec: CommandSpec = { use: 'status', short: 'Show container health status' };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(): Promise<void> {
    const app = this.app;
    if (!app.config) {
      throw new Error('no .drun.yaml config found');
    }
    const client = await app.newClient();
    try {
      const name = new Executor(client, app.config, app.options.quiet).containerName();
      const containers = await findProjectContainers(client, name);
      const container = containers[0];
      if (!container) {
        out(`Container: ${name}\n`);
        out('Status: not created\n');
        return;
      }

      out(`Container: ${name}\n`);
      out(`Status: ${container.State}\n`);
      out(`Image: ${container.Image}\n`);

      if (container.State === 'running') {
        try {
          await client.containerStatsOneShot(container.Id);
          out('Stats: available (use docker stats for live view)\n');
        } catch {
          // Go skips the line when stats are unavailable.
        }
        try {
          const top = await client.containerTop(container.Id);
          out(`Processes: ${top.Processes.length}\n`);
        } catch {
          // Same for the process list.
        }
      }
    } finally {
      await client.close();
    }
  }
}
