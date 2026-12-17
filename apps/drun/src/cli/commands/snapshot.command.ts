import { createReadStream, createWriteStream } from 'node:fs';
import { Command, SubCommand } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { findProjectContainers } from '@/cli/commands/container.commands';
import { Executor } from '@/cli/executor';
import { exactArgs } from '@/cli/framework/args';
import { DrunCommand } from '@/cli/framework/drun-command';
import { stringFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { wrapError } from '@/common/errors';
import { formatDateTime } from '@/common/format';
import type { Config } from '@/config/config';

function out(text: string): void {
  process.stdout.write(text);
}

/** Image reference of a snapshot: `drun-snapshot/<container>:<snapshot>`. */
export function snapshotImageName(projectName: string, snapshotName: string): string {
  return `drun-snapshot/${projectName}:${snapshotName}`;
}

/** First image reference (or id) in a `docker load` response: `Loaded image: <ref>` / `Loaded image ID: <id>`. */
export function loadedImageReference(response: string): string {
  const match = /Loaded image(?: ID)?: ([^\s"\\]+)/.exec(response);
  return match?.[1] ?? '';
}

/** Go `formatSize`: `512 B`, `1.5 KB`, `2.0 GB` (1024-based). */
export function formatSize(bytes: number): string {
  const unit = 1024;
  if (bytes < unit) {
    return `${bytes} B`;
  }
  let div = unit;
  let exp = 0;
  for (let n = Math.floor(bytes / unit); n >= unit; n = Math.floor(n / unit)) {
    div *= unit;
    exp++;
  }
  return `${(bytes / div).toFixed(1)} ${'KMGTPE'.charAt(exp)}B`;
}

function requireConfig(app: AppContext): Config {
  if (!app.config) {
    throw new Error('no .drun.yaml config found');
  }
  return app.config;
}

@SubCommand({ name: 'create' })
export class SnapshotCreateCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'create <name>',
    short: 'Create a snapshot',
    args: exactArgs(1),
    flags: [stringFlag('comment', 'm', 'Snapshot comment')],
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(args: string[], flags: FlagValues): Promise<void> {
    const app = this.app;
    const cfg = requireConfig(app);
    const name = args[0] as string;
    const client = await app.newClient();
    try {
      const containerName = new Executor(client, cfg, app.options.quiet).containerName();
      const containers = await findProjectContainers(client, containerName);
      const container = containers[0];
      if (!container) {
        throw new Error("no container found for this project (run 'drun run' first)");
      }

      if (!app.options.quiet) {
        out(`Creating snapshot '${name}' from container ${containerName}...\n`);
      }

      let commit;
      try {
        commit = await client.containerCommit(container.Id, {
          reference: snapshotImageName(containerName, name),
          comment: flags.string('comment'),
          author: 'drun',
        });
      } catch (err) {
        throw wrapError('failed to create snapshot', err);
      }

      out(`Snapshot '${name}' created (image: ${commit.id.slice(0, 12)})\n`);
    } finally {
      await client.close();
    }
  }
}

@SubCommand({ name: 'list', aliases: ['ls'] })
export class SnapshotListCommand extends DrunCommand {
  protected readonly spec: CommandSpec = { use: 'list', short: 'List snapshots', aliases: ['ls'] };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(): Promise<void> {
    const client = await this.app.newClient();
    try {
      let images;
      try {
        images = await client.imageList({ filters: { reference: ['drun-snapshot/*'] } });
      } catch (err) {
        throw wrapError('failed to list images', err);
      }

      if (images.length === 0) {
        out('No snapshots found\n');
        return;
      }

      out('Snapshots:\n');
      for (const img of images) {
        for (const tag of img.RepoTags ?? []) {
          const separator = tag.indexOf(':');
          const repo = separator === -1 ? tag : tag.slice(0, separator);
          const name = separator === -1 ? 'unnamed' : tag.slice(separator + 1);
          const project = repo.startsWith('drun-snapshot/') ? repo.slice('drun-snapshot/'.length) : repo;
          const created = formatDateTime(new Date(img.Created * 1000));
          out(`  ${project}/${name}  ${created}  ${formatSize(img.Size)}\n`);
        }
      }
    } finally {
      await client.close();
    }
  }
}

@SubCommand({ name: 'restore' })
export class SnapshotRestoreCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'restore <name>',
    short: 'Restore from a snapshot',
    args: exactArgs(1),
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(args: string[]): Promise<void> {
    const app = this.app;
    const cfg = requireConfig(app);
    const name = args[0] as string;
    const client = await app.newClient();
    try {
      const executor = new Executor(client, cfg, app.options.quiet);
      const containerName = executor.containerName();
      const imageName = snapshotImageName(containerName, name);

      let images;
      try {
        images = await client.imageList({ filters: { reference: [imageName] } });
      } catch (err) {
        throw wrapError('failed to find snapshot', err);
      }
      if (images.length === 0) {
        throw new Error(`snapshot '${name}' not found`);
      }

      if (!app.options.quiet) {
        out(`Restoring from snapshot '${name}'...\n`);
      }

      const containers = await findProjectContainers(client, containerName);
      const container = containers[0];
      if (container) {
        if (container.State === 'running') {
          try {
            await client.containerStop(container.Id, 5);
          } catch (err) {
            throw wrapError('failed to stop container', err);
          }
        }
        try {
          await client.containerRemove(container.Id, { force: true });
        } catch (err) {
          throw wrapError('failed to remove container', err);
        }
      }

      cfg.image = imageName;
      try {
        await executor.getOrCreateContainer();
      } catch (err) {
        throw wrapError('failed to create container from snapshot', err);
      }

      out(`Restored from snapshot '${name}'\n`);
    } finally {
      await client.close();
    }
  }
}

@SubCommand({ name: 'delete', aliases: ['rm'] })
export class SnapshotDeleteCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'delete <name>',
    short: 'Delete a snapshot',
    aliases: ['rm'],
    args: exactArgs(1),
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(args: string[]): Promise<void> {
    const app = this.app;
    const cfg = requireConfig(app);
    const name = args[0] as string;
    const client = await app.newClient();
    try {
      const containerName = new Executor(client, cfg, app.options.quiet).containerName();
      const imageName = snapshotImageName(containerName, name);

      if (!app.options.quiet) {
        out(`Deleting snapshot '${name}'...\n`);
      }
      try {
        await client.imageRemove(imageName, { force: true });
      } catch (err) {
        throw wrapError('failed to delete snapshot', err);
      }
      out(`Snapshot '${name}' deleted\n`);
    } finally {
      await client.close();
    }
  }
}

@SubCommand({ name: 'export' })
export class SnapshotExportCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'export <name>',
    short: 'Export a snapshot to file',
    args: exactArgs(1),
    flags: [stringFlag('output', 'o', 'Output file path')],
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(args: string[], flags: FlagValues): Promise<void> {
    const app = this.app;
    const cfg = requireConfig(app);
    const name = args[0] as string;
    const client = await app.newClient();
    try {
      const containerName = new Executor(client, cfg, app.options.quiet).containerName();
      const imageName = snapshotImageName(containerName, name);
      const output = flags.string('output') || `${name}.tar`;

      if (!app.options.quiet) {
        out(`Exporting snapshot '${name}' to ${output}...\n`);
      }

      let reader;
      try {
        reader = await client.imageSave([imageName]);
      } catch (err) {
        throw wrapError('failed to export snapshot', err);
      }

      const file = createWriteStream(output);
      try {
        await new Promise<void>((resolve, reject) => {
          file.once('open', () => resolve());
          file.once('error', reject);
        });
      } catch (err) {
        reader.destroy();
        throw wrapError('failed to create output file', err);
      }

      let written = 0;
      try {
        await new Promise<void>((resolve, reject) => {
          reader.on('data', (chunk: Buffer) => {
            written += chunk.length;
          });
          reader.once('error', reject);
          file.once('error', reject);
          file.once('finish', () => resolve());
          reader.pipe(file);
        });
      } catch (err) {
        throw wrapError('failed to write snapshot', err);
      }

      out(`Exported snapshot '${name}' to ${output} (${formatSize(written)})\n`);
    } finally {
      await client.close();
    }
  }
}

@SubCommand({ name: 'import' })
export class SnapshotImportCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'import <file>',
    short: 'Import a snapshot from file',
    args: exactArgs(1),
    flags: [stringFlag('name', 'n', 'Name for imported snapshot')],
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(args: string[], flags: FlagValues): Promise<void> {
    const app = this.app;
    const cfg = requireConfig(app);
    const filePath = args[0] as string;
    const client = await app.newClient();
    try {
      if (!app.options.quiet) {
        out(`Importing snapshot from ${filePath}...\n`);
      }

      const file = createReadStream(filePath);
      try {
        await new Promise<void>((resolve, reject) => {
          file.once('open', () => resolve());
          file.once('error', reject);
        });
      } catch (err) {
        throw wrapError('failed to open file', err);
      }

      let response: Buffer;
      try {
        response = await client.imageLoad(file, true);
      } catch (err) {
        throw wrapError('failed to import snapshot', err);
      }

      out(`Imported snapshot from ${filePath}\n`);

      const name = flags.string('name');
      if (name !== '') {
        // Go only printed the new name; the image is now really tagged with it.
        const loaded = loadedImageReference(response.toString('utf8'));
        if (loaded === '') {
          throw new Error(`failed to tag snapshot: no image found in ${filePath}`);
        }
        const containerName = new Executor(client, cfg, app.options.quiet).containerName();
        const imageName = snapshotImageName(containerName, name);
        try {
          await client.imageTag(loaded, imageName);
        } catch (err) {
          throw wrapError('failed to tag snapshot', err);
        }
        out(`Tagged as ${imageName}\n`);
      }
    } finally {
      await client.close();
    }
  }
}

@Command({
  name: 'snapshot',
  subCommands: [
    SnapshotCreateCommand,
    SnapshotListCommand,
    SnapshotRestoreCommand,
    SnapshotDeleteCommand,
    SnapshotExportCommand,
    SnapshotImportCommand,
  ],
})
export class SnapshotCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'snapshot',
    short: 'Manage container snapshots',
    long: 'Create, list, restore, and manage container snapshots.',
    runnable: false,
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected execute(): Promise<void> {
    return Promise.resolve();
  }
}
