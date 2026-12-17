import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { Executor } from '@/cli/executor';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, stringFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { cancelOnSignals } from '@/common/context';
import { ExitCodeError, wrapError } from '@/common/errors';
import { goSlice } from '@/common/format';
import type { Config } from '@/config/config';
import { DEFAULT_PUBLISH_HOST_IP, publishesContainerPort } from '@/config/network';
import { isTTY } from '@/tty/tty';

/**
 * The config's ports plus the dev-mode LSP/DAP ports. Those debugger ports always bind to
 * 127.0.0.1 (anyone who reaches them can run code in the container); a `ports:` entry for the
 * same container port wins, so `0.0.0.0:6389:6389` there is the explicit way to expose one.
 */
export function withDevPorts(cfg: Config): string[] {
  const ports = [...cfg.ports];
  for (const service of [cfg.dev?.lsp, cfg.dev?.dap]) {
    const port = service?.port ?? 0;
    if (port > 0 && !publishesContainerPort(ports, port)) {
      ports.push(`${DEFAULT_PUBLISH_HOST_IP}:${port}:${port}`);
    }
  }
  return ports;
}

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

    if (app.options.dev) {
      cfg.ports = withDevPorts(cfg);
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
