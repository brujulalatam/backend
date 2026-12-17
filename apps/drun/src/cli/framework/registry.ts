import type { CliCommand, CommandSpec, FlagSpec } from '@/cli/framework/types';

/** Cobra metadata attached to each Commander command (help rendering, global flag lookup). */
const specs = new WeakMap<CliCommand, CommandSpec>();

export function registerSpec(command: CliCommand, spec: CommandSpec): void {
  specs.set(command, spec);
}

export function specOf(command: CliCommand): CommandSpec | undefined {
  return specs.get(command);
}

/** Commands from the root down to `command`. */
export function commandChain(command: CliCommand): CliCommand[] {
  const chain: CliCommand[] = [];
  let current: CliCommand | null = command;
  while (current) {
    chain.unshift(current);
    current = current.parent;
  }
  return chain;
}

export function rootOf(command: CliCommand): CliCommand {
  return commandChain(command)[0] as CliCommand;
}

/** Cobra `CommandPath()`: `drun snapshot create`. */
export function commandPath(command: CliCommand): string {
  return commandChain(command)
    .map((c) => c.name())
    .join(' ');
}

/** The persistent flags declared by the root command. */
export function persistentFlagsOf(command: CliCommand): FlagSpec[] {
  return specOf(rootOf(command))?.persistentFlags ?? [];
}

/** Local flag names of a command (they shadow persistent flags with the same name). */
export function localFlagNames(command: CliCommand): Set<string> {
  return new Set((specOf(command)?.flags ?? []).map((flag) => flag.name));
}

/** Cobra `InheritedFlags()`: the root's persistent flags not shadowed by a local flag. */
export function inheritedFlags(command: CliCommand): FlagSpec[] {
  if (!command.parent) {
    return [];
  }
  const local = localFlagNames(command);
  return persistentFlagsOf(command).filter((flag) => !local.has(flag.name));
}
