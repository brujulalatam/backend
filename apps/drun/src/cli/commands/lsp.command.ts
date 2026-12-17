import { Command, SubCommand } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { Executor } from '@/cli/executor';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { cancelOnSignals } from '@/common/context';
import { wrapError } from '@/common/errors';
import { LspService, type LspServiceInfo } from '@/lsp/lsp.service';

function printJson(value: unknown): void {
  process.stdout.write(`${LspService.toJson(value)}\n`);
}

@SubCommand({ name: 'start' })
export class LspStartCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'start [server]',
    short: 'Start an LSP service',
    long: `Start an LSP server in the container. If no server is specified,
starts the default LSP server defined in the preset.`,
    example: `  drun lsp start gopls
  drun lsp start pylsp
  drun lsp start --detach`,
    flags: [boolFlag('detach', 'd', 'Run in background')],
  };

  constructor(
    app: AppContext,
    private readonly lsp: LspService,
  ) {
    super(app);
  }

  protected async execute(args: string[], flags: FlagValues): Promise<void> {
    const app = this.app;
    const cfg = app.config;
    if (!cfg) {
      throw new Error('no .drun.yaml config found in current directory');
    }
    const lspConfig = cfg.dev?.lsp;
    if (!lspConfig) {
      throw new Error('no LSP configuration found in preset or .drun.yaml');
    }
    const serverName = args[0] ?? lspConfig.name ?? '';

    const client = await app.newClient();
    const { signal, stop } = cancelOnSignals();
    try {
      const executor = new Executor(client, cfg, app.options.quiet);
      await executor.ensureImage(signal);
      const containerId = await executor.getOrCreateContainer(signal);

      const info: LspServiceInfo = this.lsp.serviceInfo(serverName, lspConfig, 'starting');

      if (flags.bool('detach')) {
        try {
          await executor.exec.exec(
            containerId,
            ['/bin/sh', '-c', `${lspConfig.command ?? ''} &`],
            { workingDir: cfg.workdir, env: cfg.env },
            signal,
          );
        } catch (err) {
          throw wrapError('failed to start LSP server', err);
        }
        info.status = 'running';
        printJson(info);
        return;
      }

      info.status = 'running';
      printJson(info);

      const result = await executor.exec.exec(
        containerId,
        ['/bin/sh', '-c', lspConfig.command ?? ''],
        { workingDir: cfg.workdir, env: cfg.env, stdout: process.stdout, stderr: process.stderr },
        signal,
      );
      if (result.exitCode !== 0) {
        throw new Error(`LSP server exited with code ${result.exitCode}`);
      }
    } finally {
      stop();
      await client.close();
    }
  }
}

@SubCommand({ name: 'status' })
export class LspStatusCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'status',
    short: 'Show status of LSP services',
    long: 'Show the status of running LSP services in the container.',
  };

  constructor(
    app: AppContext,
    private readonly lsp: LspService,
  ) {
    super(app);
  }

  protected execute(): Promise<void> {
    const cfg = this.app.config;
    if (!cfg) {
      throw new Error('no .drun.yaml config found in current directory');
    }
    const services = this.lsp.configuredServices(cfg);
    if (services.length === 0) {
      process.stdout.write('[]\n');
      return Promise.resolve();
    }
    printJson(services);
    return Promise.resolve();
  }
}

@SubCommand({ name: 'stop' })
export class LspStopCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'stop [server]',
    short: 'Stop an LSP service',
    long: 'Stop a running LSP server in the container.',
  };

  constructor(
    app: AppContext,
    private readonly lsp: LspService,
  ) {
    super(app);
  }

  protected async execute(args: string[]): Promise<void> {
    const app = this.app;
    const cfg = app.config;
    if (!cfg) {
      throw new Error('no .drun.yaml config found in current directory');
    }
    if (args.length === 0 && !cfg.dev?.lsp) {
      throw new Error('no server specified and no default LSP configuration found');
    }
    const serverName = args[0] ?? cfg.dev?.lsp?.name ?? '';

    const client = await app.newClient();
    try {
      const executor = new Executor(client, cfg, app.options.quiet);
      const containerId = await executor.getOrCreateContainer();
      try {
        await executor.exec.exec(containerId, ['/bin/sh', '-c', this.lsp.stopCommand(serverName)], {
          workingDir: cfg.workdir,
        });
      } catch (err) {
        throw wrapError('failed to stop LSP server', err);
      }
      printJson(this.lsp.stoppedInfo(serverName));
    } finally {
      await client.close();
    }
  }
}

@Command({ name: 'lsp', subCommands: [LspStartCommand, LspStatusCommand, LspStopCommand] })
export class LspCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'lsp',
    short: 'Manage LSP services',
    long: 'Start, stop, and manage Language Server Protocol (LSP) services for editor integration.',
    runnable: false,
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected execute(): Promise<void> {
    return Promise.resolve();
  }
}
