import type { CliCommand } from '@/cli/framework/types';

/** A Commander parse error (`CommanderError`), recognized by shape. */
export interface CommanderErrorLike {
  code: string;
  exitCode: number;
  message: string;
}

export function isCommanderError(err: unknown): err is CommanderErrorLike {
  return (
    err instanceof Error &&
    typeof (err as unknown as Partial<CommanderErrorLike>).code === 'string' &&
    (err as unknown as CommanderErrorLike).code.startsWith('commander.') &&
    typeof (err as unknown as Partial<CommanderErrorLike>).exitCode === 'number'
  );
}

/**
 * Rewrites a Commander parse error into the pflag/cobra message the Go binary prints
 * (`unknown flag: --foo`, `unknown shorthand flag: 'x' in -x`, `flag needs an argument: --image`).
 */
export function cobraMessage(err: CommanderErrorLike): string {
  const quoted = /'([^']+)'/.exec(err.message)?.[1] ?? '';
  switch (err.code) {
    case 'commander.unknownOption': {
      if (quoted.startsWith('--')) {
        return `unknown flag: ${quoted.split('=')[0]}`;
      }
      if (quoted.startsWith('-')) {
        return `unknown shorthand flag: '${quoted.charAt(1)}' in ${quoted}`;
      }
      return err.message.replace(/^error: /, '');
    }
    case 'commander.optionMissingArgument': {
      const long = /--([\w-]+)/.exec(quoted)?.[1];
      return long ? `flag needs an argument: --${long}` : err.message.replace(/^error: /, '');
    }
    case 'commander.unknownCommand':
      return `unknown command "${quoted}"`;
    default:
      return err.message.replace(/^error: /, '').split('\n')[0] ?? err.message;
  }
}

/** Levenshtein distance, case-insensitive like cobra's `SuggestionsFor`. */
function levenshtein(a: string, b: string): number {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  const d: number[][] = Array.from({ length: s.length + 1 }, (_, i) => [i, ...new Array<number>(t.length).fill(0)]);
  for (let j = 1; j <= t.length; j++) {
    (d[0] as number[])[j] = j;
  }
  for (let j = 1; j <= t.length; j++) {
    for (let i = 1; i <= s.length; i++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      const row = d[i] as number[];
      const prev = d[i - 1] as number[];
      row[j] = Math.min((prev[j] as number) + 1, (row[j - 1] as number) + 1, (prev[j - 1] as number) + cost);
    }
  }
  return (d[s.length] as number[])[t.length] as number;
}

/** Cobra `findSuggestions`: `\n\nDid you mean this?\n\tname\n` or an empty string. */
export function commandSuggestions(root: CliCommand, typed: string): string {
  const suggestions = [...root.commands.map((command) => command.name()), 'help']
    .sort()
    .filter((name) => levenshtein(typed, name) <= 2 || name.toLowerCase().startsWith(typed.toLowerCase()));
  if (suggestions.length === 0) {
    return '';
  }
  return `\n\nDid you mean this?\n${suggestions.map((name) => `\t${name}\n`).join('')}`;
}
