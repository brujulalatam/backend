import { CommandRunner } from 'nest-commander';
import { AppContext, GlobalOptions } from '@/cli/app-context';
import {
  boolFlag,
  collectFlags,
  createOption,
  readFlag,
  stringArrayFlag,
  stringFlag,
  type FlagValues,
} from '@/cli/framework/flags';
import { helpString } from '@/cli/framework/help';
import { commandChain, localFlagNames, registerSpec, specOf } from '@/cli/framework/registry';
import type { CliCommand, CommandSpec, FlagSpec } from '@/cli/framework/types';

/** The root command's persistent flags (cobra `PersistentFlags()`), in declaration order. */
export const GLOBAL_FLAGS: readonly FlagSpec[] = [
  stringFlag('config', undefined, 'Config file path'),
  boolFlag('verbose', 'v', 'Verbose output'),
  boolFlag('quiet', 'q', 'Quiet output'),
  stringFlag('image', undefined, 'Override image'),
  stringArrayFlag('network', undefined, 'Join network (repeatable)'),
  boolFlag('host-network', undefined, 'Use host network'),
  stringArrayFlag('port', 'p', 'Expose port (repeatable)'),
  stringArrayFlag('env', 'e', 'Set env var (repeatable)'),
  boolFlag('sandbox', undefined, 'Enable sandbox mode'),
  boolFlag('rebuild', undefined, 'Rebuild image'),
  boolFlag('no-cache', undefined, 'Disable all caching'),
  boolFlag('dev', undefined, 'Enable dev mode (expose LSP/DAP ports)'),
  stringFlag('runtime', undefined, 'Runtime backend: docker, sandbox, vz (macOS), firecracker (Linux)'),
];

const VERSION_FLAG = boolFlag('version', undefined, 'version for drun');

/**
 * Applies a cobra command spec to a Commander command: local and persistent flags, aliases,
 * cobra-style help, positional option parsing and error handling that throws instead of exiting.
 */
export function configureCommand(command: CliCommand, spec: CommandSpec): void {
  registerSpec(command, spec);

  const local = spec.flags ?? [];
  const localNames = new Set(local.map((flag) => flag.name));
  for (const flag of local) {
    command.addOption(createOption(command, flag));
  }
  // Persistent flags are accepted at every level, like cobra; a local flag with the same name wins.
  for (const flag of GLOBAL_FLAGS) {
    if (!localNames.has(flag.name)) {
      command.addOption(createOption(command, flag));
    }
  }
  if (spec.persistentFlags) {
    command.addOption(createOption(command, VERSION_FLAG));
  }

  if (spec.aliases && spec.aliases.length > 0) {
    command.aliases(spec.aliases);
  }
  command.configureHelp({ formatHelp: (cmd) => helpString(cmd as CliCommand) });
  command.configureOutput({
    writeOut: (text) => process.stdout.write(text),
    writeErr: (text) => process.stderr.write(text),
    outputError: () => undefined,
  });
  command.exitOverride();
  command.addHelpCommand(false);
  command.allowExcessArguments(true);
  command.enablePositionalOptions(true);
  if (spec.interspersed === false) {
    command.passThroughOptions(true);
  }
}

/**
 * The effective global options of an invocation: persistent flags may be given at any level of
 * the command chain; repeatable flags accumulate, booleans are OR-ed and strings keep the last.
 */
export function resolveGlobalOptions(command: CliCommand): GlobalOptions {
  const opts = new GlobalOptions();
  for (const level of commandChain(command)) {
    const local = localFlagNames(level);
    for (const flag of GLOBAL_FLAGS) {
      if (local.has(flag.name)) {
        continue;
      }
      const value = readFlag(level, flag);
      if (value === undefined) {
        continue;
      }
      switch (flag.name) {
        case 'config':
          opts.configPath = value as string;
          break;
        case 'verbose':
          opts.verbose ||= value as boolean;
          break;
        case 'quiet':
          opts.quiet ||= value as boolean;
          break;
        case 'image':
          opts.image = value as string;
          break;
        case 'network':
          opts.network.push(...(value as string[]));
          break;
        case 'host-network':
          opts.hostNetwork ||= value as boolean;
          break;
        case 'port':
          opts.ports.push(...(value as string[]));
          break;
        case 'env':
          opts.env.push(...(value as string[]));
          break;
        case 'sandbox':
          opts.sandbox ||= value as boolean;
          break;
        case 'rebuild':
          opts.rebuild ||= value as boolean;
          break;
        case 'no-cache':
          opts.noCache ||= value as boolean;
          break;
        case 'dev':
          opts.dev ||= value as boolean;
          break;
        case 'runtime':
          opts.runtime = value as string;
          break;
      }
    }
  }
  return opts;
}

/**
 * Base class of every drun command. Subclasses declare their cobra `spec` and implement
 * `execute`; parsing, argument validation, help and the root's `PersistentPreRunE`
 * (`AppContext.initialize`) happen here.
 */
export abstract class DrunCommand extends CommandRunner {
  protected abstract readonly spec: CommandSpec;

  constructor(protected readonly app: AppContext) {
    super();
  }

  override setCommand(command: CliCommand): this {
    super.setCommand(command);
    configureCommand(command, this.spec);
    return this;
  }

  /** The Commander command this runner is bound to. */
  get cli(): CliCommand {
    return this.command;
  }

  async run(args: string[]): Promise<void> {
    const command = this.command;
    if (specOf(command)?.runnable === false) {
      process.stdout.write(helpString(command));
      return;
    }
    const argsError = this.spec.args?.(args);
    if (argsError) {
      throw new Error(argsError);
    }
    await this.app.initialize(resolveGlobalOptions(command));
    await this.execute(args, collectFlags(command, this.spec.flags ?? []));
  }

  protected abstract execute(args: string[], flags: FlagValues): Promise<void>;
}
