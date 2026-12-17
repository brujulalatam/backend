import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '@/common/format';
import { wrapError } from '@/common/errors';
import { ConfigError } from '@/config/errors';

/** `setup.deps`: a dependency command re-run when one of the trigger files changes. */
export class DepsConfig {
  command = '';
  triggers: string[] = [];

  constructor(init: Partial<Pick<DepsConfig, 'command' | 'triggers'>> = {}) {
    Object.assign(this, init);
  }
}

/** One named step of `setup.steps`. */
export class SetupStep {
  name = '';
  run = '';
  dependsOn: string[] = [];
  invalidateOn: string[] = [];
  cache = false;

  constructor(init: Partial<Pick<SetupStep, 'name' | 'run' | 'dependsOn' | 'invalidateOn' | 'cache'>> = {}) {
    Object.assign(this, init);
  }
}

/** `setup:` section of `.drun.yaml`. */
export class SetupConfig {
  packages: string[] = [];
  run: string[] = [];
  deps?: DepsConfig;
  steps: SetupStep[] = [];

  constructor(init: Partial<Pick<SetupConfig, 'packages' | 'run' | 'deps' | 'steps'>> = {}) {
    Object.assign(this, init);
  }

  hasContent(): boolean {
    return this.packages.length > 0 || this.run.length > 0 || this.steps.length > 0;
  }

  validate(): void {
    if (this.steps.length === 0) {
      return;
    }

    const names = new Set<string>();
    for (const step of this.steps) {
      if (step.name === '') {
        throw new ConfigError('setup.steps', 'step name is required');
      }
      if (names.has(step.name)) {
        throw new ConfigError('setup.steps', `duplicate step name: ${step.name}`);
      }
      names.add(step.name);
    }

    for (const step of this.steps) {
      for (const dep of step.dependsOn) {
        if (!names.has(dep)) {
          throw new ConfigError('setup.steps', `step "${step.name}" depends on unknown step "${dep}"`);
        }
      }
    }

    this.getStepsInOrder();
  }

  hash(): string {
    const parts: string[] = [...this.packages].sort();
    parts.push(...this.run);
    for (const step of this.steps) {
      parts.push(step.name, step.run);
    }
    return sha256Hex(...parts).slice(0, 16);
  }

  /** Hash of the trigger files' names and contents; empty when there are no triggers. */
  depsHash(projectDir: string): string {
    if (!this.deps || this.deps.triggers.length === 0) {
      return '';
    }

    const parts: Array<string | Buffer> = [];
    for (const trigger of [...this.deps.triggers].sort()) {
      let data: Buffer;
      try {
        data = readFileSync(join(projectDir, trigger));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw wrapError(`failed to read trigger file ${trigger}`, err);
      }
      parts.push(trigger, data);
    }
    return sha256Hex(...parts).slice(0, 16);
  }

  /** Steps in dependency order (Kahn's algorithm, ties broken alphabetically). */
  getStepsInOrder(): SetupStep[] | undefined {
    if (this.steps.length === 0) {
      return undefined;
    }

    const graph = new Map<string, string[]>();
    const inDegree = new Map<string, number>();
    const stepMap = new Map<string, SetupStep>();

    for (const step of this.steps) {
      graph.set(step.name, []);
      inDegree.set(step.name, 0);
      stepMap.set(step.name, step);
    }
    for (const step of this.steps) {
      for (const dep of step.dependsOn) {
        graph.get(dep)?.push(step.name);
        inDegree.set(step.name, (inDegree.get(step.name) ?? 0) + 1);
      }
    }

    let queue = [...inDegree.entries()].filter(([, degree]) => degree === 0).map(([name]) => name);
    queue.sort();

    const result: SetupStep[] = [];
    while (queue.length > 0) {
      const name = queue[0] as string;
      queue = queue.slice(1);
      result.push(stepMap.get(name) as SetupStep);

      const dependents = [...(graph.get(name) ?? [])].sort();
      for (const next of dependents) {
        const degree = (inDegree.get(next) ?? 0) - 1;
        inDegree.set(next, degree);
        if (degree === 0) {
          queue.push(next);
          queue.sort();
        }
      }
    }

    if (result.length !== this.steps.length) {
      throw new ConfigError('setup.steps', 'circular dependency detected');
    }
    return result;
  }
}
