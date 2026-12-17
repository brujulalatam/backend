import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { DrunCommand } from '@/cli/framework/drun-command';
import { HELP_COMMAND_SHORT, helpString, usageString } from '@/cli/framework/help';
import { rootOf } from '@/cli/framework/registry';
import type { CliCommand, CommandSpec } from '@/cli/framework/types';

/** Cobra's `%#q` of a `[]string`: ``[`a` `b`]``. */
function goBackquotedSlice(values: readonly string[]): string {
  return `[${values.map((value) => `\`${value}\``).join(' ')}]`;
}

/** Cobra's built-in `help [command]`. */
@Command({ name: 'help' })
export class HelpCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'help [command]',
    short: HELP_COMMAND_SHORT,
    long: `Help provides help for any command in the application.
Simply type drun help [path to command] for full details.`,
  };

  constructor(app: AppContext) {
    super(app);
  }

  override async run(args: string[]): Promise<void> {
    const root = rootOf(this.command);
    let target: CliCommand = root;
    for (const name of args) {
      const next = target.commands.find((sub) => sub.name() === name || sub.aliases().includes(name));
      if (!next) {
        // Cobra: unknown root topics fail, extra words below a subcommand are ignored.
        if (target === root) {
          process.stderr.write(`Unknown help topic ${goBackquotedSlice(args)}\n`);
          process.stderr.write(usageString(root));
          return;
        }
        break;
      }
      target = next;
    }
    process.stdout.write(target === this.command ? helpString(this.command) : helpString(target));
    return Promise.resolve();
  }

  protected execute(): Promise<void> {
    return Promise.resolve();
  }
}
