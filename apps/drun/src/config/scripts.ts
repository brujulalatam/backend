import { errorMessage } from '@/common/errors';
import { ConfigError } from '@/config/errors';
import { parsePortBinding } from '@/config/network';

/** One entry of the `scripts:` map. */
export class Script {
  command = '';
  description = '';
  ports: string[] = [];
  env: string[] = [];
  composite: string[] = [];
  workdir = '';

  constructor(init: Partial<Pick<Script, 'command' | 'description' | 'ports' | 'env' | 'composite' | 'workdir'>> = {}) {
    Object.assign(this, init);
  }

  validate(name: string): void {
    const hasCommand = this.command !== '';
    const hasComposite = this.composite.length > 0;

    if (!hasCommand && !hasComposite) {
      throw new ConfigError(`scripts.${name}`, 'script must have either command or composite');
    }
    if (hasCommand && hasComposite) {
      throw new ConfigError(`scripts.${name}`, 'script cannot have both command and composite');
    }
    for (const port of this.ports) {
      try {
        parsePortBinding(port);
      } catch (err) {
        throw new ConfigError(`scripts.${name}.ports`, errorMessage(err));
      }
    }
  }

  isComposite(): boolean {
    return this.composite.length > 0;
  }

  getCommand(args: readonly string[] = []): string {
    if (this.isComposite()) {
      return '';
    }
    if (args.length === 0) {
      return this.command;
    }
    return `${this.command} ${args.join(' ')}`;
  }
}

/** A concrete command produced by resolving a (possibly composite) script. */
export interface ScriptExecution {
  name: string;
  command: string;
  ports: string[];
  env: string[];
  workdir: string;
}

/**
 * Flattens a script into the commands to run. Arguments go to the last child of a composite
 * script only. Throws a `ConfigError` for unknown scripts and circular references.
 */
export function resolveComposite(
  scripts: Readonly<Record<string, Script>>,
  name: string,
  args: readonly string[] = [],
): ScriptExecution[] {
  return resolveCompositeInternal(scripts, name, args, new Set());
}

function resolveCompositeInternal(
  scripts: Readonly<Record<string, Script>>,
  name: string,
  args: readonly string[],
  visited: Set<string>,
): ScriptExecution[] {
  const script = Object.prototype.hasOwnProperty.call(scripts, name) ? scripts[name] : undefined;
  if (!script) {
    throw new ConfigError('scripts', `unknown script: ${name}`);
  }
  if (visited.has(name)) {
    throw new ConfigError('scripts', `circular reference detected in script: ${name}`);
  }
  visited.add(name);
  try {
    if (!script.isComposite()) {
      return [
        {
          name,
          command: script.getCommand(args),
          ports: script.ports,
          env: script.env,
          workdir: script.workdir,
        },
      ];
    }

    const result: ScriptExecution[] = [];
    script.composite.forEach((childName, index) => {
      const childArgs = index === script.composite.length - 1 ? args : [];
      result.push(...resolveCompositeInternal(scripts, childName, childArgs, visited));
    });
    return result;
  } finally {
    visited.delete(name);
  }
}
