import { commandPath, inheritedFlags, specOf } from '@/cli/framework/registry';
import type { CliCommand, FlagSpec } from '@/cli/framework/types';

/**
 * Renders help and usage text exactly like cobra's default templates and pflag's
 * `FlagUsages`, so `drun --help` matches the Go binary.
 */

const MIN_NAME_PADDING = 11;

export const HELP_COMMAND_SHORT = 'Help about any command';

function helpFlag(command: CliCommand): FlagSpec {
  return { name: 'help', shorthand: 'h', type: 'bool', usage: `help for ${command.name()}` };
}

function versionFlag(command: CliCommand): FlagSpec {
  return { name: 'version', type: 'bool', usage: `version for ${command.name()}` };
}

function isDefaultZero(spec: FlagSpec): boolean {
  switch (spec.type) {
    case 'bool':
    case 'stringArray':
      return true;
    case 'int':
      return (spec.defaultValue ?? 0) === 0;
    default:
      return (spec.defaultValue ?? '') === '';
  }
}

/** pflag `FlagSet.FlagUsages()` for a set of flags (sorted by name). */
export function flagUsages(flags: readonly FlagSpec[]): string {
  const sorted = [...flags].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines: Array<{ head: string; usage: string }> = [];
  let maxLen = 0;
  for (const flag of sorted) {
    let head = flag.shorthand ? `  -${flag.shorthand}, --${flag.name}` : `      --${flag.name}`;
    if (flag.type !== 'bool') {
      head += ` ${flag.type}`;
    }
    maxLen = Math.max(maxLen, head.length);
    let usage = flag.usage;
    if (!isDefaultZero(flag)) {
      usage +=
        flag.type === 'string' ? ` (default ${JSON.stringify(flag.defaultValue)})` : ` (default ${flag.defaultValue})`;
    }
    lines.push({ head, usage });
  }
  return lines.map(({ head, usage }) => `${head} ${' '.repeat(maxLen - head.length)} ${usage}\n`).join('');
}

function trimTrailingWhitespace(text: string): string {
  return text.replace(/\s+$/, '');
}

function isRunnable(command: CliCommand): boolean {
  return specOf(command)?.runnable !== false;
}

function visibleSubcommands(command: CliCommand): CliCommand[] {
  return command.commands
    .filter((sub) => specOf(sub) !== undefined)
    .sort((a, b) => (a.name() < b.name() ? -1 : a.name() > b.name() ? 1 : 0));
}

/** Cobra `UseLine()`. */
export function useLine(command: CliCommand): string {
  const use = specOf(command)?.use ?? command.name();
  let line = command.parent ? `${commandPath(command.parent)} ${use}` : use;
  if (!line.includes('[flags]')) {
    line += ' [flags]';
  }
  return line;
}

function localFlags(command: CliCommand): FlagSpec[] {
  const spec = specOf(command);
  const flags = [...(spec?.flags ?? [])];
  if (!command.parent) {
    flags.push(...(spec?.persistentFlags ?? []), versionFlag(command));
  }
  flags.push(helpFlag(command));
  return flags;
}

/** Cobra's usage template (`cmd.UsageString()`). */
export function usageString(command: CliCommand): string {
  const spec = specOf(command);
  const subcommands = visibleSubcommands(command);
  const path = commandPath(command);
  let out = 'Usage:';
  if (isRunnable(command)) {
    out += `\n  ${useLine(command)}`;
  }
  if (subcommands.length > 0) {
    out += `\n  ${path} [command]`;
  }
  if (spec?.aliases && spec.aliases.length > 0) {
    out += `\n\nAliases:\n  ${[command.name(), ...spec.aliases].join(', ')}`;
  }
  if (spec?.example) {
    out += `\n\nExamples:\n${spec.example}`;
  }
  if (subcommands.length > 0) {
    const entries = subcommands.map((sub) => ({ name: sub.name(), short: specOf(sub)?.short ?? '' }));
    const padding = Math.max(MIN_NAME_PADDING, ...entries.map((entry) => entry.name.length));
    out += '\n\nAvailable Commands:';
    for (const entry of entries) {
      out += `\n  ${entry.name.padEnd(padding)} ${entry.short}`;
    }
  }
  out += `\n\nFlags:\n${trimTrailingWhitespace(flagUsages(localFlags(command)))}`;
  const inherited = inheritedFlags(command);
  if (inherited.length > 0) {
    out += `\n\nGlobal Flags:\n${trimTrailingWhitespace(flagUsages(inherited))}`;
  }
  if (subcommands.length > 0) {
    out += `\n\nUse "${path} [command] --help" for more information about a command.`;
  }
  return `${out}\n`;
}

/** Cobra's help template: the long (or short) description followed by the usage. */
export function helpString(command: CliCommand): string {
  const spec = specOf(command);
  const description = spec?.long || spec?.short || '';
  const head = description ? `${trimTrailingWhitespace(description)}\n\n` : '';
  return `${head}${usageString(command)}`;
}
