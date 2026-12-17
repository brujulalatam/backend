import { Command, SubCommand } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { DrunCommand } from '@/cli/framework/drun-command';
import type { CommandSpec } from '@/cli/framework/types';

@SubCommand({ name: 'list' })
export class EnvListCommand extends DrunCommand {
  protected readonly spec: CommandSpec = { use: 'list', short: 'List branch environments' };

  constructor(app: AppContext) {
    super(app);
  }

  protected execute(): Promise<void> {
    process.stdout.write('Branch environments:\n');
    process.stdout.write('  (no environments)\n');
    return Promise.resolve();
  }
}

@SubCommand({ name: 'prune' })
export class EnvPruneCommand extends DrunCommand {
  protected readonly spec: CommandSpec = { use: 'prune', short: 'Remove old environments' };

  constructor(app: AppContext) {
    super(app);
  }

  protected execute(): Promise<void> {
    process.stdout.write('Pruning old environments...\n');
    return Promise.resolve();
  }
}

@Command({ name: 'env', subCommands: [EnvListCommand, EnvPruneCommand] })
export class EnvCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'env',
    short: 'Manage branch environments',
    long: 'List, prune, and manage per-branch container environments.',
    runnable: false,
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected execute(): Promise<void> {
    return Promise.resolve();
  }
}
