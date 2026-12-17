import type { DockerClient } from '@/runtime/docker-client';

export const ChangeType = {
  Added: 'added',
  Removed: 'removed',
  Modified: 'modified',
} as const;
export type ChangeType = (typeof ChangeType)[keyof typeof ChangeType];

interface Typed {
  type: ChangeType;
}

export class PackageChange implements Typed {
  name = '';
  type: ChangeType = ChangeType.Added;
  oldVersion = '';
  newVersion = '';

  constructor(init: Partial<Pick<PackageChange, 'name' | 'type' | 'oldVersion' | 'newVersion'>> = {}) {
    Object.assign(this, init);
  }

  getType(): ChangeType {
    return this.type;
  }

  toString(): string {
    switch (this.type) {
      case ChangeType.Added:
        return `+ ${this.name} (${this.newVersion})`;
      case ChangeType.Removed:
        return `- ${this.name} (${this.oldVersion})`;
      case ChangeType.Modified:
        return `~ ${this.name} (${this.oldVersion} -> ${this.newVersion})`;
    }
    return this.name;
  }
}

export class EnvChange implements Typed {
  name = '';
  type: ChangeType = ChangeType.Added;
  oldValue = '';
  newValue = '';

  constructor(init: Partial<Pick<EnvChange, 'name' | 'type' | 'oldValue' | 'newValue'>> = {}) {
    Object.assign(this, init);
  }

  getType(): ChangeType {
    return this.type;
  }

  toString(): string {
    switch (this.type) {
      case ChangeType.Added:
        return `+ ${this.name}=${this.newValue}`;
      case ChangeType.Removed:
        return `- ${this.name}=${this.oldValue}`;
      case ChangeType.Modified:
        return `~ ${this.name}: ${this.oldValue} -> ${this.newValue}`;
    }
    return this.name;
  }
}

export class FileChange implements Typed {
  path = '';
  type: ChangeType = ChangeType.Added;
  oldHash = '';
  newHash = '';

  constructor(init: Partial<Pick<FileChange, 'path' | 'type' | 'oldHash' | 'newHash'>> = {}) {
    Object.assign(this, init);
  }

  getType(): ChangeType {
    return this.type;
  }

  toString(): string {
    switch (this.type) {
      case ChangeType.Added:
        return `+ ${this.path}`;
      case ChangeType.Removed:
        return `- ${this.path}`;
      case ChangeType.Modified:
        return `~ ${this.path}`;
    }
    return this.path;
  }
}

export class ToolChange implements Typed {
  name = '';
  type: ChangeType = ChangeType.Added;
  oldVersion = '';
  newVersion = '';
  path = '';

  constructor(init: Partial<Pick<ToolChange, 'name' | 'type' | 'oldVersion' | 'newVersion' | 'path'>> = {}) {
    Object.assign(this, init);
  }

  getType(): ChangeType {
    return this.type;
  }

  toString(): string {
    switch (this.type) {
      case ChangeType.Added:
        return `+ ${this.name} (${this.newVersion})`;
      case ChangeType.Removed:
        return `- ${this.name} (${this.oldVersion})`;
      case ChangeType.Modified:
        return `~ ${this.name} (${this.oldVersion} -> ${this.newVersion})`;
    }
    return this.name;
  }
}

function countChanges(changes: readonly Typed[]): { added: number; removed: number; modified: number } {
  const counts = { added: 0, removed: 0, modified: 0 };
  for (const change of changes) {
    switch (change.type) {
      case ChangeType.Added:
        counts.added++;
        break;
      case ChangeType.Removed:
        counts.removed++;
        break;
      case ChangeType.Modified:
        counts.modified++;
        break;
    }
  }
  return counts;
}

/** Changes between a baseline and the current state of a container. */
export class DiffResult {
  packageChanges: PackageChange[] = [];
  envChanges: EnvChange[] = [];
  fileChanges: FileChange[] = [];
  toolChanges: ToolChange[] = [];

  hasChanges(): boolean {
    return (
      this.packageChanges.length > 0 ||
      this.envChanges.length > 0 ||
      this.fileChanges.length > 0 ||
      this.toolChanges.length > 0
    );
  }

  addPackageChange(change: PackageChange): void {
    this.packageChanges.push(change);
  }

  addEnvChange(change: EnvChange): void {
    this.envChanges.push(change);
  }

  addFileChange(change: FileChange): void {
    this.fileChanges.push(change);
  }

  addToolChange(change: ToolChange): void {
    this.toolChanges.push(change);
  }

  summary(): string {
    if (!this.hasChanges()) {
      return 'No changes detected';
    }
    const parts: string[] = [];
    const describe = (changes: readonly Typed[], label: string): void => {
      if (changes.length > 0) {
        const { added, removed, modified } = countChanges(changes);
        parts.push(`${changes.length} ${label} changes (+${added}/-${removed}/~${modified})`);
      }
    };
    describe(this.packageChanges, 'package');
    describe(this.envChanges, 'environment');
    describe(this.fileChanges, 'file');
    describe(this.toolChanges, 'tool');
    return parts.join(', ');
  }
}

export class PackageInfo {
  constructor(
    public name = '',
    public version = '',
  ) {}

  toString(): string {
    return `${this.name} (${this.version})`;
  }
}

export class ToolInfo {
  constructor(
    public name = '',
    public version = '',
    public path = '',
  ) {}

  toString(): string {
    return `${this.name} (${this.version})`;
  }
}

export class FileInfo {
  constructor(
    public path = '',
    public hash = '',
    public size = 0,
    public mode = '',
  ) {}

  toString(): string {
    return `${this.path} [${this.hash}]`;
  }
}

/** The recorded state a container is compared with. */
export class Baseline {
  packages: PackageInfo[] = [];
  envVars: Record<string, string> = {};
  files: FileInfo[] = [];
  tools: ToolInfo[] = [];
}

interface Entry {
  key: string;
  value: string;
}

/** Shared three-way comparison: modified/removed in baseline order, then added in current order. */
function diffMaps<T>(
  baseline: readonly Entry[],
  current: readonly Entry[],
  build: (key: string, type: ChangeType, oldValue: string, newValue: string) => T,
): T[] {
  const baselineMap = new Map<string, string>();
  for (const entry of baseline) {
    baselineMap.set(entry.key, entry.value);
  }
  const currentMap = new Map<string, string>();
  for (const entry of current) {
    currentMap.set(entry.key, entry.value);
  }

  const changes: T[] = [];
  for (const [key, oldValue] of baselineMap) {
    const newValue = currentMap.get(key);
    if (newValue !== undefined) {
      if (newValue !== oldValue) {
        changes.push(build(key, ChangeType.Modified, oldValue, newValue));
      }
    } else {
      changes.push(build(key, ChangeType.Removed, oldValue, ''));
    }
  }
  for (const [key, newValue] of currentMap) {
    if (!baselineMap.has(key)) {
      changes.push(build(key, ChangeType.Added, '', newValue));
    }
  }
  return changes;
}

export function diffPackages(baseline: readonly PackageInfo[], current: readonly PackageInfo[]): PackageChange[] {
  return diffMaps(
    baseline.map((p) => ({ key: p.name, value: p.version })),
    current.map((p) => ({ key: p.name, value: p.version })),
    (name, type, oldVersion, newVersion) => new PackageChange({ name, type, oldVersion, newVersion }),
  );
}

export function diffEnvVars(
  baseline: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): EnvChange[] {
  return diffMaps(
    Object.entries(baseline).map(([key, value]) => ({ key, value })),
    Object.entries(current).map(([key, value]) => ({ key, value })),
    (name, type, oldValue, newValue) => new EnvChange({ name, type, oldValue, newValue }),
  );
}

export function diffFiles(baseline: readonly FileInfo[], current: readonly FileInfo[]): FileChange[] {
  return diffMaps(
    baseline.map((f) => ({ key: f.path, value: f.hash })),
    current.map((f) => ({ key: f.path, value: f.hash })),
    (path, type, oldHash, newHash) => new FileChange({ path, type, oldHash, newHash }),
  );
}

export function diffTools(baseline: readonly ToolInfo[], current: readonly ToolInfo[]): ToolChange[] {
  return diffMaps(
    baseline.map((t) => ({ key: t.name, value: t.version })),
    current.map((t) => ({ key: t.name, value: t.version })),
    (name, type, oldVersion, newVersion) => new ToolChange({ name, type, oldVersion, newVersion }),
  );
}

/** Compares a container with a baseline. Like the Go code, `diff` returns an empty result. */
export class Differ {
  constructor(readonly client: DockerClient | null = null) {}

  diff(_containerId: string, _baseline: Baseline, _signal?: AbortSignal): Promise<DiffResult> {
    if (!this.client) {
      return Promise.reject(new Error('no Docker client available'));
    }
    return Promise.resolve(new DiffResult());
  }
}

export class DiffDisplay {
  format(result: DiffResult): string {
    if (!result.hasChanges()) {
      return 'No changes detected\n';
    }
    let out = '';
    const section = (title: string, changes: ReadonlyArray<{ toString(): string }>): void => {
      if (changes.length > 0) {
        out += `=== ${title} ===\n`;
        for (const change of changes) {
          out += `${change.toString()}\n`;
        }
        out += '\n';
      }
    };
    section('Packages', result.packageChanges);
    section('Environment', result.envChanges);
    section('Files', result.fileChanges);
    section('Tools', result.toolChanges);
    return out;
  }
}
