import { sha256Hex } from '@/common/format';
import { goQuote } from '@/common/go-quote';

type StepFields = Pick<Step, 'name' | 'run' | 'dependsOn' | 'invalidateOn' | 'cache'>;

/** A node of the setup-step dependency graph. */
export class Step {
  name = '';
  run = '';
  dependsOn: string[] = [];
  invalidateOn: string[] = [];
  cache = false;
  private clean = false;

  constructor(init: Partial<StepFields> = {}) {
    Object.assign(this, init);
  }

  isDirty(): boolean {
    return !this.clean;
  }

  markDirty(): void {
    this.clean = false;
  }

  markClean(): void {
    this.clean = true;
  }

  hash(): string {
    return sha256Hex(this.name, this.run, ...this.dependsOn, ...this.invalidateOn).slice(0, 16);
  }
}

/** Go `NewStep(name, run)`. */
export function newStep(name: string, run: string): Step {
  return new Step({ name, run });
}

/** Dependency graph of setup steps. */
export class Graph {
  private readonly steps = new Map<string, Step>();

  addStep(step: Step): void {
    if (this.steps.has(step.name)) {
      throw new Error(`duplicate step: ${step.name}`);
    }
    this.steps.set(step.name, step);
  }

  getStep(name: string): Step | undefined {
    return this.steps.get(name);
  }

  len(): number {
    return this.steps.size;
  }

  /** Steps in dependency order (Kahn's algorithm, ties broken alphabetically). */
  topologicalSort(): Step[] {
    if (this.steps.size === 0) {
      return [];
    }

    for (const step of this.steps.values()) {
      for (const dep of step.dependsOn) {
        if (!this.steps.has(dep)) {
          throw new Error(`unknown dependency ${goQuote(dep)} for step ${goQuote(step.name)}`);
        }
      }
    }

    const inDegree = new Map<string, number>();
    for (const name of this.steps.keys()) {
      inDegree.set(name, 0);
    }

    const dependents = new Map<string, string[]>();
    for (const [name, step] of this.steps) {
      for (const dep of step.dependsOn) {
        dependents.set(dep, [...(dependents.get(dep) ?? []), name]);
        inDegree.set(name, (inDegree.get(name) ?? 0) + 1);
      }
    }

    const queue = [...inDegree.entries()].filter(([, degree]) => degree === 0).map(([name]) => name);
    queue.sort();

    const result: Step[] = [];
    while (queue.length > 0) {
      const name = queue.shift() as string;
      result.push(this.steps.get(name) as Step);

      const deps = [...(dependents.get(name) ?? [])].sort();
      for (const dep of deps) {
        const degree = (inDegree.get(dep) ?? 0) - 1;
        inDegree.set(dep, degree);
        if (degree === 0) {
          queue.push(dep);
        }
      }
    }

    if (result.length !== this.steps.size) {
      throw new Error('cycle detected in dependency graph');
    }
    return result;
  }

  /** Throws `cycle detected: a -> b` when the graph has a cycle (unknown dependencies are ignored). */
  detectCycle(): void {
    const color = new Map<string, number>();

    const visit = (name: string): void => {
      color.set(name, 1);
      const step = this.steps.get(name) as Step;
      for (const dep of step.dependsOn) {
        if (!this.steps.has(dep)) {
          continue;
        }
        switch (color.get(dep) ?? 0) {
          case 1:
            throw new Error(`cycle detected: ${name} -> ${dep}`);
          case 0:
            visit(dep);
            break;
        }
      }
      color.set(name, 2);
    };

    for (const name of this.steps.keys()) {
      if ((color.get(name) ?? 0) === 0) {
        visit(name);
      }
    }
  }

  /** Marks every step downstream of `name` dirty and returns their names (breadth-first). */
  invalidateDownstream(name: string): string[] {
    const dependents = new Map<string, string[]>();
    for (const [stepName, step] of this.steps) {
      for (const dep of step.dependsOn) {
        dependents.set(dep, [...(dependents.get(dep) ?? []), stepName]);
      }
    }

    const visited = new Set<string>();
    const queue = [name];
    const result: string[] = [];

    while (queue.length > 0) {
      const current = queue.shift() as string;
      for (const dep of dependents.get(current) ?? []) {
        if (!visited.has(dep)) {
          visited.add(dep);
          result.push(dep);
          queue.push(dep);
          this.steps.get(dep)?.markDirty();
        }
      }
    }

    return result;
  }
}
