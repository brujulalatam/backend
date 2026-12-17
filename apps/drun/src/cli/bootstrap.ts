import { CommandFactory, CommandRunnerService } from 'nest-commander';
import { AppModule } from '@/app.module';
import { AppContext } from '@/cli/app-context';
import { DrunRootCommand } from '@/cli/commands/root.command';
import { ScriptCommand } from '@/cli/commands/scripts.command';
import { cobraMessage, isCommanderError } from '@/cli/framework/errors';
import type { CliCommand } from '@/cli/framework/types';
import { errorMessage, ExitCodeError } from '@/common/errors';
import { Loader } from '@/config/loader';

/**
 * Go `addScriptCommands`: every script in the current directory's `.drun.yaml` that does not
 * collide with a built-in command (or alias) becomes a top-level command.
 */
export function addScriptCommands(root: CliCommand, app: AppContext): void {
  let scripts;
  try {
    scripts = new Loader(process.cwd()).load().scripts;
  } catch {
    return;
  }

  const existing = new Set<string>();
  for (const command of root.commands) {
    existing.add(command.name());
    command.aliases().forEach((alias) => existing.add(alias));
  }

  for (const [name, script] of Object.entries(scripts)) {
    if (existing.has(name)) {
      continue;
    }
    const runner = new ScriptCommand(app, name, script);
    const command = root.createCommand(name);
    runner.setCommand(command);
    command.action(() => runner.run(command.args));
    root.addCommand(command);
  }
}

/** Maps the outcome of a run to the process exit code, printing errors like Go's `main`. */
export function exitCodeFor(err: unknown): number {
  if (err === undefined) {
    return 0;
  }
  if (err instanceof ExitCodeError) {
    return err.exitCode;
  }
  if (isCommanderError(err)) {
    if (err.exitCode === 0) {
      return 0;
    }
    process.stderr.write(`Error: ${cobraMessage(err)}\n`);
    return 1;
  }
  process.stderr.write(`Error: ${errorMessage(err)}\n`);
  return 1;
}

/**
 * Builds the Nest application, parses `argv` (`node drun ...`) and runs the command. Resolves
 * with the exit code instead of exiting, so tests can drive the CLI in-process.
 */
export async function runCli(argv: string[] = process.argv): Promise<number> {
  let failure: unknown;
  const app = await CommandFactory.createWithoutRunning(AppModule, {
    logger: ['error'],
    enablePositionalOptions: true,
    serviceErrorHandler: (err: Error) => {
      failure = err;
    },
  });
  try {
    const root = app.get(DrunRootCommand).cli;
    addScriptCommands(root, app.get(AppContext));
    await app.get(CommandRunnerService).run(argv);
  } catch (err) {
    failure ??= err;
  } finally {
    await app.close();
  }
  return exitCodeFor(failure);
}
