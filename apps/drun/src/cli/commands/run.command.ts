import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { Executor } from '@/cli/executor';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, stringFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { cancelOnSignals } from '@/common/context';
import { ExitCodeError, wrapError } from '@/common/errors';
import { goSlice } from '@/common/format';
import { isTTY } from '@/tty/tty';

@Command({ name: 'run' })
export class RunCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'run [flags] [command] [args...]',
    short: 'Run a command in a container',
    long: `Run a command in a drun-managed container. If no command is provided,
an interactive shell is started.`,
    example: `  drun run go test ./...
  drun run --shell
  drun run npm install
  drun run python --version`,
    flags: [
      boolFlag('shell', undefined, 'Start an interactive shell'),
      boolFlag('interactive', 'i', 'Keep STDIN open'),
      boolFlag('detach', 'd', 'Run in background'),
      stringFlag('workdir', 'w', 'Working directory'),
      stringFlag('user', 'u', 'User to run as'),
      boolFlag('setup', undefined, 'Run setup before command'),
    ],
    // Flags stop at the first positional argument so `drun run ls -la` passes `-la` to ls.
    interspersed: false,
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(args: string[], flags: FlagValues): Promise<void> {
    const app = this.app;
    const cfg = app.config;
    if (!cfg) {
      throw new Error('no .drun.yaml config found in current directory');
    }

    if (app.options.env.length > 0) {
      cfg.env = [...cfg.env, ...app.options.env];
    }

    if (app.options.dev && cfg.dev) {
      if (cfg.dev.lsp && (cfg.dev.lsp.port ?? 0) > 0) {
        cfg.ports = [...cfg.ports, String(cfg.dev.lsp.port)];
      }
      if (cfg.dev.dap && (cfg.dev.dap.port ?? 0) > 0) {
        cfg.ports = [...cfg.ports, String(cfg.dev.dap.port)];
      }
    }

    const client = await app.newClient();
    const { signal, stop } = cancelOnSignals();
    let exitCode: number;
    try {
      const executor = new Executor(client, cfg, app.options.quiet);
      await executor.ensureImage(signal);
      const containerId = await executor.getOrCreateContainer(signal);

      if (flags.bool('setup')) {
        try {
          await executor.runSetup(containerId, signal);
        } catch (err) {
          throw wrapError('setup failed', err);
        }
      }

      let interactive = flags.bool('interactive');
      let command: string[];
      if (flags.bool('shell') || args.length === 0) {
        command = ['/bin/sh'];
        interactive = true;
      } else {
        command = args;
      }
      if (!interactive) {
        interactive = isTTY();
      }

      if (!app.options.quiet && !interactive) {
        process.stdout.write(`Running: ${goSlice(command)}\n`);
      }

      exitCode = await executor.run(containerId, command, interactive, signal);
    } finally {
      stop();
      await client.close();
    }

    if (exitCode !== 0) {
      throw new ExitCodeError(exitCode);
    }
  }
}
