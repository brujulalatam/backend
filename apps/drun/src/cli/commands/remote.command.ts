import { basename, posix } from 'node:path';
import { Command, SubCommand } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { exactArgs } from '@/cli/framework/args';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, intFlag, stringArrayFlag, stringFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { errorMessage, wrapError } from '@/common/errors';
import { RemoteService } from '@/remote/remote.service';

const DEFAULT_EXCLUDES = ['.git', '.drun', 'node_modules', '__pycache__', '*.pyc', '.DS_Store'];

function out(text: string): void {
  process.stdout.write(text);
}

/** Joins arguments for a remote shell, quoting the ones with spaces (Go `joinArgs`). */
export function joinArgs(args: readonly string[]): string {
  return args.map((arg) => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ');
}

/** `/tmp/drun/<project>`: remote paths are POSIX even when drun runs on Windows. */
function defaultRemotePath(): string {
  return posix.join('/tmp/drun', basename(process.cwd()));
}

@SubCommand({ name: 'add' })
export class RemoteAddCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'add <name> <host>',
    short: 'Add a remote host',
    args: exactArgs(2),
    example: `  drun remote add myserver example.com
  drun remote add dev dev.example.com --user ubuntu
  drun remote add prod 192.168.1.100 --port 2222 --key ~/.ssh/prod_key`,
    flags: [
      stringFlag('user', 'u', 'SSH user (default: current user)'),
      intFlag('port', 'p', 'SSH port', 22),
      stringFlag('key', 'k', 'SSH private key path'),
      stringFlag('docker-host', undefined, 'Custom DOCKER_HOST on remote'),
    ],
  };

  constructor(
    app: AppContext,
    private readonly remote: RemoteService,
  ) {
    super(app);
  }

  protected async execute(args: string[], flags: FlagValues): Promise<void> {
    const [name, host] = args as [string, string];
    const config = this.remote.newRemoteConfig({
      name,
      host,
      user: flags.string('user') || (process.env.USER ?? ''),
      port: flags.int('port'),
      keyPath: flags.string('key'),
      dockerHost: flags.string('docker-host'),
    });

    this.remote.newRemoteStore().add(config);

    try {
      await this.remote.newRemoteManager().testConnection(config);
      out(`Remote '${name}' added and connection verified.\n`);
    } catch (err) {
      out(`Warning: connection test failed: ${errorMessage(err)}\n`);
      out('Remote saved but may not be reachable.\n');
    }
  }
}

@SubCommand({ name: 'list', aliases: ['ls'] })
export class RemoteListCommand extends DrunCommand {
  protected readonly spec: CommandSpec = { use: 'list', short: 'List remote hosts', aliases: ['ls'] };

  constructor(
    app: AppContext,
    private readonly remote: RemoteService,
  ) {
    super(app);
  }

  protected execute(): Promise<void> {
    const configs = this.remote.newRemoteStore().list();
    if (configs.length === 0) {
      out('No remotes configured\n');
      out("Use 'drun remote add <name> <host>' to add one\n");
      return Promise.resolve();
    }

    out('Configured remotes:\n');
    for (const c of configs) {
      let line = `  ${c.name}  ${c.user}@${c.host}`;
      if (c.port !== 0 && c.port !== 22) {
        line += `:${c.port}`;
      }
      out(`${line}\n`);
    }
    return Promise.resolve();
  }
}

@SubCommand({ name: 'remove', aliases: ['rm'] })
export class RemoteRemoveCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'remove <name>',
    short: 'Remove a remote host',
    aliases: ['rm'],
    args: exactArgs(1),
  };

  constructor(
    app: AppContext,
    private readonly remote: RemoteService,
  ) {
    super(app);
  }

  protected execute(args: string[]): Promise<void> {
    this.remote.newRemoteStore().remove(args[0] as string);
    out(`Remote '${args[0]}' removed\n`);
    return Promise.resolve();
  }
}

@SubCommand({ name: 'test' })
export class RemoteTestCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'test <name>',
    short: 'Test connection to a remote host',
    args: exactArgs(1),
  };

  constructor(
    app: AppContext,
    private readonly remote: RemoteService,
  ) {
    super(app);
  }

  protected async execute(args: string[]): Promise<void> {
    const config = this.remote.newRemoteStore().get(args[0] as string);
    const manager = this.remote.newRemoteManager();

    out(`Testing connection to ${config.sshTarget()}...\n`);
    try {
      await manager.testConnection(config);
    } catch (err) {
      throw wrapError('connection failed', err);
    }
    out('SSH connection: OK\n');

    out('Testing Docker...\n');
    let output: string;
    try {
      output = await manager.runRemoteCommand(config, "docker version --format '{{.Server.Version}}'");
    } catch (err) {
      throw wrapError('Docker test failed', err);
    }
    out(`Docker version: ${output}\n`);
    out('All tests passed!\n');
  }
}

@SubCommand({ name: 'sync' })
export class RemoteSyncCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'sync',
    short: 'Sync current directory to remote host',
    long: `Synchronize the current project directory to a remote host using rsync.
The files will be synced to the specified path on the remote.`,
    example: `  drun remote sync --remote myserver --path /home/user/project
  drun remote sync -r myserver -p /tmp/project --delete
  drun remote sync -r myserver -p /opt/app --exclude node_modules --exclude .git`,
    flags: [
      stringFlag('remote', 'r', 'Remote name (required)'),
      stringFlag('path', 'P', 'Remote path (default: /tmp/drun/<project>)'),
      boolFlag('delete', undefined, "Delete files on remote that don't exist locally"),
      boolFlag('dry-run', undefined, 'Show what would be synced without syncing'),
      stringArrayFlag('exclude', 'x', 'Exclude pattern (repeatable)'),
    ],
  };

  constructor(
    app: AppContext,
    private readonly remote: RemoteService,
  ) {
    super(app);
  }

  protected async execute(_args: string[], flags: FlagValues): Promise<void> {
    const remoteName = flags.string('remote');
    if (remoteName === '') {
      throw new Error('remote name is required (use --remote or -r)');
    }
    const config = this.remote.newRemoteStore().get(remoteName);
    const remotePath = flags.string('path') || defaultRemotePath();

    try {
      await this.remote.newRemoteManager().runRemoteCommand(config, `mkdir -p ${remotePath}`);
    } catch (err) {
      throw wrapError('failed to create remote directory', err);
    }

    const cwd = process.cwd();
    out(`Syncing ${cwd} to ${config.sshTarget()}:${remotePath}\n`);

    const dryRun = flags.bool('dry-run');
    try {
      await this.remote.newSyncer(config).sync(cwd, remotePath, {
        delete: flags.bool('delete'),
        dryRun,
        exclude: [...flags.stringArray('exclude'), ...DEFAULT_EXCLUDES],
      });
    } catch (err) {
      throw wrapError('sync failed', err);
    }

    if (!dryRun) {
      out('Sync complete!\n');
    }
  }
}

@SubCommand({ name: 'run' })
export class RemoteRunCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'run [flags] [command...]',
    short: 'Run a command on a remote Docker host',
    long: `Run a drun command on a remote Docker host.
Optionally sync files before running.`,
    example: `  drun remote run -r myserver -p /tmp/project --sync go test ./...
  drun remote run -r myserver -p /opt/app docker ps`,
    flags: [
      stringFlag('remote', 'r', 'Remote name (required)'),
      stringFlag('path', 'P', 'Remote working directory'),
      boolFlag('sync', undefined, 'Sync files before running'),
    ],
  };

  constructor(
    app: AppContext,
    private readonly remote: RemoteService,
  ) {
    super(app);
  }

  protected async execute(args: string[], flags: FlagValues): Promise<void> {
    const remoteName = flags.string('remote');
    if (remoteName === '') {
      throw new Error('remote name is required (use --remote or -r)');
    }
    if (args.length === 0) {
      throw new Error('command is required');
    }

    const config = this.remote.newRemoteStore().get(remoteName);
    const manager = this.remote.newRemoteManager();
    let remotePath = flags.string('path');

    if (flags.bool('sync')) {
      if (remotePath === '') {
        remotePath = defaultRemotePath();
      }
      out(`Syncing to ${config.sshTarget()}:${remotePath}...\n`);
      try {
        await this.remote.newSyncer(config).sync(process.cwd(), remotePath, { exclude: [...DEFAULT_EXCLUDES] });
      } catch (err) {
        throw wrapError('sync failed', err);
      }
    }

    const remoteCmd = `cd ${remotePath} && ${joinArgs(args)}`;
    out(`Running on ${remoteName}: ${joinArgs(args)}\n`);
    const output = await manager.runRemoteCommand(config, remoteCmd);
    if (output !== '') {
      out(`${output}\n`);
    }
  }
}

@Command({
  name: 'remote',
  subCommands: [
    RemoteAddCommand,
    RemoteListCommand,
    RemoteRemoveCommand,
    RemoteTestCommand,
    RemoteSyncCommand,
    RemoteRunCommand,
  ],
})
export class RemoteCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'remote',
    short: 'Manage remote Docker hosts',
    long: 'Add, list, and manage remote Docker hosts for running containers remotely.',
    runnable: false,
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected execute(): Promise<void> {
    return Promise.resolve();
  }
}
