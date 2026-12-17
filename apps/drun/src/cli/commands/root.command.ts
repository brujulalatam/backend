import { RootCommand } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { DrunCommand, GLOBAL_FLAGS } from '@/cli/framework/drun-command';
import { commandSuggestions } from '@/cli/framework/errors';
import { helpString } from '@/cli/framework/help';
import type { CommandSpec } from '@/cli/framework/types';
import type { FlagValues } from '@/cli/framework/flags';
import { versionString } from '@/version';

/** `drun`: prints its help, `--version`, or an unknown-command error. */
@RootCommand({ name: 'drun' })
export class DrunRootCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'drun',
    short: 'Run code in Docker containers with minimal friction',
    long: `drun is a CLI tool for running code in Docker containers with minimal friction.
It maintains persistent containers, handles environment setup, and provides
excellent developer experience.`,
    persistentFlags: [...GLOBAL_FLAGS],
    runnable: false,
  };

  constructor(app: AppContext) {
    super(app);
  }

  override async run(args: string[]): Promise<void> {
    const command = this.command;
    if (args.length > 0) {
      throw new Error(`unknown command "${args[0]}" for "drun"${commandSuggestions(command, args[0] as string)}`);
    }
    if (command.getOptionValue('version') === true) {
      process.stdout.write(`drun version ${versionString()}\n`);
      return;
    }
    process.stdout.write(helpString(command));
    return Promise.resolve();
  }

  protected execute(_args: string[], _flags: FlagValues): Promise<void> {
    return Promise.resolve();
  }
}
