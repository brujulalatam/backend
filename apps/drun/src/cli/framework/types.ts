import type { CommandRunner } from 'nest-commander';

/**
 * The Commander `Command` class nest-commander builds commands with. It is taken from
 * nest-commander's own typings because the workspace root hoists an older `commander`.
 */
export type CliCommand = Parameters<CommandRunner['setCommand']>[0];

/** Commander's `Option` class (same origin as `CliCommand`). */
export type CliOption = ReturnType<CliCommand['createOption']>;

/** Value types of the pflag flags drun declares. */
export type FlagType = 'bool' | 'string' | 'stringArray' | 'int';

/** One cobra/pflag flag. */
export interface FlagSpec {
  /** Long name without dashes (`no-cache`). */
  name: string;
  /** Single-letter shorthand without the dash. */
  shorthand?: string;
  type: FlagType;
  usage: string;
  /** Default value; only non-zero defaults are shown in help, like pflag. */
  defaultValue?: string | number;
}

/** Cobra positional argument validator: returns an error message or `undefined`. */
export type ArgsValidator = (args: readonly string[]) => string | undefined;

/** The cobra fields of a command that drive parsing and help output. */
export interface CommandSpec {
  /** Cobra `Use` (`create <name>`). The first word is the command name. */
  use: string;
  short: string;
  long?: string;
  example?: string;
  aliases?: string[];
  flags?: FlagSpec[];
  /** Cobra `Args`; `undefined` accepts anything. */
  args?: ArgsValidator;
  /** False for a group command without `RunE`: it prints its help. */
  runnable?: boolean;
  /** False mirrors `SetInterspersed(false)`: flags stop at the first positional argument. */
  interspersed?: boolean;
  /** Persistent flags, declared on the root command only. */
  persistentFlags?: FlagSpec[];
}
