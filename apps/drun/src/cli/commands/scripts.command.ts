import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { Executor } from '@/cli/executor';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { cancelOnSignals } from '@/common/context';
import { ExitCodeError, wrapError } from '@/common/errors';
import type { Config } from '@/config/config';
import type { Script } from '@/config/scripts';

/** `drun scripts --list` output. */
export function listScripts(cfg: Config): void {
  const names = Object.keys(cfg.scripts).sort();
  if (names.length === 0) {
    process.stdout.write('No scripts defined in .drun.yaml\n');
    return;
  }

  process.stdout.write('Available scripts:\n');
  const maxLen = Math.max(...names.map((name) => name.length));
  for (const name of names) {
    const script = cfg.scripts[name] as Script;
    const padding = ' '.repeat(maxLen - name.length);
    if (script.description !== '') {
      process.stdout.write(`  ${name}${padding}  ${script.description}\n`);
    } else if (script.composite.length > 0) {
      process.stdout.write(`  ${name}${padding}  [${script.composite.join(', ')}]\n`);
    } else {
      process.stdout.write(`  ${name}${padding}  ${script.command}\n`);
    }
  }
}

/** Runs a script in the project container; a nonzero exit code ends the process with it. */
export async function runScript(app: AppContext, setup: boolean, name: string, args: string[]): Promise<void> {
  const cfg = app.config as Config;
  if (!Object.prototype.hasOwnProperty.call(cfg.scripts, name)) {
    throw new Error(`script not found: ${name}`);
  }

  const client = await app.newClient();
  const { signal, stop } = cancelOnSignals();
  let exitCode: number;
  try {
    const executor = new Executor(client, cfg, app.options.quiet);
    await executor.ensureImage(signal);
    const containerId = await executor.getOrCreateContainer(signal);

    if (setup) {
      try {
        await executor.runSetup(containerId, signal);
      } catch (err) {
        throw wrapError('setup failed', err);
      }
    }

    exitCode = await executor.runScript(containerId, name, args, signal);
  } finally {
    stop();
    await client.close();
  }

  if (exitCode !== 0) {
    throw new ExitCodeError(exitCode);
  }
}

@Command({ name: 'scripts' })
export class ScriptsCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'scripts [name] [args...]',
    short: 'List or run project scripts',
    long: `List available scripts or run a named script from .drun.yaml.
Scripts can be simple commands or composite scripts that run multiple commands.`,
    example: `  drun scripts           # List available scripts
  drun scripts test      # Run the 'test' script
  drun scripts dev       # Run the 'dev' script`,
    flags: [boolFlag('list', 'l', 'List available scripts'), boolFlag('setup', undefined, 'Run setup before script')],
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(args: string[], flags: FlagValues): Promise<void> {
    const cfg = this.app.config;
    if (!cfg) {
      throw new Error('no .drun.yaml config found');
    }
    if (flags.bool('list') || args.length === 0) {
      listScripts(cfg);
      return;
    }
    await runScript(this.app, flags.bool('setup'), args[0] as string, args.slice(1));
  }
}

/** A top-level command generated for a `.drun.yaml` script (`drun test` runs script `test`). */
export class ScriptCommand extends DrunCommand {
  protected readonly spec: CommandSpec;

  constructor(
    app: AppContext,
    private readonly scriptName: string,
    script: Script,
  ) {
    super(app);
    let description = script.description;
    if (description === '') {
      description =
        script.composite.length > 0
          ? `Run composite script [${script.composite.join(', ')}]`
          : `Run: ${script.command}`;
    }
    this.spec = {
      use: `${scriptName} [args...]`,
      short: description,
      flags: [boolFlag('setup', undefined, 'Run setup before script')],
    };
  }

  protected async execute(args: string[], flags: FlagValues): Promise<void> {
    if (!this.app.config) {
      throw new Error('no .drun.yaml config found');
    }
    await runScript(this.app, flags.bool('setup'), this.scriptName, args);
  }
}
