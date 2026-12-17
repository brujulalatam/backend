import type { CliCommand, CliOption, FlagSpec, FlagType } from '@/cli/framework/types';

/** Flag constructors mirroring pflag's `BoolVarP`, `StringVarP`, `StringArrayVarP` and `IntVarP`. */
export function boolFlag(name: string, shorthand: string | undefined, usage: string): FlagSpec {
  return { name, shorthand, type: 'bool', usage };
}

export function stringFlag(name: string, shorthand: string | undefined, usage: string, defaultValue = ''): FlagSpec {
  return { name, shorthand, type: 'string', usage, defaultValue };
}

export function stringArrayFlag(name: string, shorthand: string | undefined, usage: string): FlagSpec {
  return { name, shorthand, type: 'stringArray', usage };
}

export function intFlag(name: string, shorthand: string | undefined, usage: string, defaultValue = 0): FlagSpec {
  return { name, shorthand, type: 'int', usage, defaultValue };
}

/** pflag's `--flag` display name in errors: `-p, --port` or `--config`. */
export function flagDisplayName(spec: FlagSpec): string {
  return spec.shorthand ? `-${spec.shorthand}, --${spec.name}` : `--${spec.name}`;
}

/** `strconv.ParseInt(s, 0, 64)` as used by pflag's int flags. */
function parseGoInt(value: string): number | undefined {
  const cleaned = value.replace(/_/g, '');
  let parsed: number;
  if (/^[+-]?0[xX][0-9a-fA-F]+$/.test(cleaned)) {
    parsed = Number.parseInt(cleaned.replace(/0[xX]/, ''), 16) * (cleaned.startsWith('-') ? -1 : 1);
  } else if (/^[+-]?0[oO]?[0-7]+$/.test(cleaned) && cleaned.replace(/^[+-]/, '').length > 1) {
    parsed = Number.parseInt(cleaned.replace(/0[oO]?/, ''), 8) * (cleaned.startsWith('-') ? -1 : 1);
  } else if (/^[+-]?0[bB][01]+$/.test(cleaned)) {
    parsed = Number.parseInt(cleaned.replace(/0[bB]/, ''), 2) * (cleaned.startsWith('-') ? -1 : 1);
  } else if (/^[+-]?\d+$/.test(cleaned)) {
    parsed = Number(cleaned);
  } else {
    return undefined;
  }
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Creates the Commander option for a flag spec. */
export function createOption(command: CliCommand, spec: FlagSpec): CliOption {
  const names = spec.shorthand ? `-${spec.shorthand}, --${spec.name}` : `--${spec.name}`;
  if (spec.type === 'bool') {
    return command.createOption(names, spec.usage);
  }
  const option = command.createOption(`${names} <value>`, spec.usage);
  if (spec.type === 'stringArray') {
    option.argParser((value: string, previous: unknown) => [...(Array.isArray(previous) ? previous : []), value]);
  } else if (spec.type === 'int') {
    option.argParser((value: string) => {
      const parsed = parseGoInt(value);
      if (parsed === undefined) {
        throw new Error(
          `invalid argument ${JSON.stringify(value)} for ${JSON.stringify(flagDisplayName(spec))} flag: ` +
            `strconv.ParseInt: parsing ${JSON.stringify(value)}: invalid syntax`,
        );
      }
      return parsed;
    });
  }
  return option;
}

/** Commander attribute name of a flag (`no-cache` → `cache`, `host-network` → `hostNetwork`). */
export function attributeName(spec: FlagSpec): string {
  const name = spec.type === 'bool' && spec.name.startsWith('no-') ? spec.name.slice(3) : spec.name;
  return name.replace(/-([a-z])/g, (_match: string, letter: string) => letter.toUpperCase());
}

export type FlagValue = boolean | string | number | string[];

/** Reads the value a flag got on one command, or `undefined` when it was not given. */
export function readFlag(command: CliCommand, spec: FlagSpec): FlagValue | undefined {
  const attribute = attributeName(spec);
  const source = command.getOptionValueSource(attribute);
  if (source !== 'cli') {
    return undefined;
  }
  const value: unknown = command.getOptionValue(attribute);
  if (spec.type === 'bool') {
    // `--no-x` is a Commander negation: the attribute becomes false when the flag is given.
    return spec.name.startsWith('no-') ? value === false : value === true;
  }
  return value as FlagValue;
}

/** Zero value of a flag type, or its declared default. */
export function defaultFlagValue(spec: FlagSpec): FlagValue {
  switch (spec.type as FlagType) {
    case 'bool':
      return false;
    case 'stringArray':
      return [];
    case 'int':
      return typeof spec.defaultValue === 'number' ? spec.defaultValue : 0;
    default:
      return typeof spec.defaultValue === 'string' ? spec.defaultValue : '';
  }
}

/** Values of a set of flags on one command, keyed by flag name, defaults filled in. */
export class FlagValues {
  constructor(
    private readonly values: ReadonlyMap<string, FlagValue>,
    private readonly given: ReadonlySet<string> = new Set(),
  ) {}

  bool(name: string): boolean {
    return this.values.get(name) === true;
  }

  string(name: string): string {
    const value = this.values.get(name);
    return typeof value === 'string' ? value : '';
  }

  int(name: string): number {
    const value = this.values.get(name);
    return typeof value === 'number' ? value : 0;
  }

  stringArray(name: string): string[] {
    const value = this.values.get(name);
    return Array.isArray(value) ? [...value] : [];
  }

  /** True when the flag was given on the command line. */
  has(name: string): boolean {
    return this.given.has(name);
  }
}

/** Reads every given flag of `specs` on `command`, with defaults for the others. */
export function collectFlags(command: CliCommand, specs: readonly FlagSpec[]): FlagValues {
  const values = new Map<string, FlagValue>();
  const given = new Set<string>();
  for (const spec of specs) {
    const value = readFlag(command, spec);
    if (value !== undefined) {
      given.add(spec.name);
    }
    values.set(spec.name, value ?? defaultFlagValue(spec));
  }
  return new FlagValues(values, given);
}
