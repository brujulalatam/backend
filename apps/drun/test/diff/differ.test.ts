import { describe, expect, it } from 'vitest';
import {
  Baseline,
  ChangeType,
  DiffDisplay,
  Differ,
  DiffResult,
  diffEnvVars,
  diffFiles,
  diffPackages,
  diffTools,
  EnvChange,
  FileChange,
  FileInfo,
  PackageChange,
  PackageInfo,
  ToolChange,
  ToolInfo,
} from '@/diff/differ';
import type { DockerClient } from '@/runtime/docker-client';

describe('differ', () => {
  it('DifferNew', () => {
    expect(new Differ(null)).toBeDefined();
  });

  it('DiffResultNew', () => {
    expect(new DiffResult().hasChanges()).toBe(false);
  });

  it('DiffResultHasChanges', () => {
    const result = new DiffResult();
    result.addPackageChange(new PackageChange({ name: 'curl', type: ChangeType.Added }));
    expect(result.hasChanges()).toBe(true);
  });

  it('ChangeTypeValues', () => {
    expect(ChangeType.Added).toBe('added');
    expect(ChangeType.Removed).toBe('removed');
    expect(ChangeType.Modified).toBe('modified');
  });

  it('PackageChangeNew', () => {
    const change = new PackageChange({ name: 'curl', type: ChangeType.Added, newVersion: '7.68.0' });
    expect(change.name).toBe('curl');
    expect(change.type).toBe(ChangeType.Added);
    expect(change.newVersion).toBe('7.68.0');
  });

  it.each([
    [new PackageChange({ name: 'curl', type: ChangeType.Added, newVersion: '7.68.0' }), '+ curl (7.68.0)'],
    [new PackageChange({ name: 'vim', type: ChangeType.Removed, oldVersion: '8.0' }), '- vim (8.0)'],
    [
      new PackageChange({ name: 'git', type: ChangeType.Modified, oldVersion: '2.25', newVersion: '2.30' }),
      '~ git (2.25 -> 2.30)',
    ],
  ])('PackageChangeString %#', (change, expected) => {
    expect(change.toString()).toBe(expected);
  });

  it('EnvChangeNew', () => {
    const change = new EnvChange({
      name: 'PATH',
      type: ChangeType.Modified,
      oldValue: '/usr/bin',
      newValue: '/usr/bin:/usr/local/bin',
    });
    expect(change.name).toBe('PATH');
    expect(change.type).toBe(ChangeType.Modified);
  });

  it.each([
    [new EnvChange({ name: 'NEW_VAR', type: ChangeType.Added, newValue: 'value' }), '+ NEW_VAR=value'],
    [new EnvChange({ name: 'OLD_VAR', type: ChangeType.Removed, oldValue: 'old' }), '- OLD_VAR=old'],
    [
      new EnvChange({ name: 'MOD_VAR', type: ChangeType.Modified, oldValue: 'old', newValue: 'new' }),
      '~ MOD_VAR: old -> new',
    ],
  ])('EnvChangeString %#', (change, expected) => {
    expect(change.toString()).toBe(expected);
  });

  it('FileChangeNew', () => {
    const change = new FileChange({ path: '/etc/hosts', type: ChangeType.Modified });
    expect(change.path).toBe('/etc/hosts');
    expect(change.type).toBe(ChangeType.Modified);
  });

  it.each([
    [new FileChange({ path: '/etc/newfile', type: ChangeType.Added }), '+ /etc/newfile'],
    [new FileChange({ path: '/etc/oldfile', type: ChangeType.Removed }), '- /etc/oldfile'],
    [new FileChange({ path: '/etc/hosts', type: ChangeType.Modified }), '~ /etc/hosts'],
  ])('FileChangeString %#', (change, expected) => {
    expect(change.toString()).toBe(expected);
  });

  it('ToolChangeNew', () => {
    const change = new ToolChange({ name: 'go', type: ChangeType.Modified, oldVersion: '1.20', newVersion: '1.21' });
    expect(change.name).toBe('go');
    expect(change.oldVersion).toBe('1.20');
    expect(change.newVersion).toBe('1.21');
  });

  it('DiffResultAddChanges', () => {
    const result = new DiffResult();
    result.addPackageChange(new PackageChange({ name: 'curl', type: ChangeType.Added }));
    result.addEnvChange(new EnvChange({ name: 'PATH', type: ChangeType.Modified }));
    result.addFileChange(new FileChange({ path: '/etc/hosts', type: ChangeType.Modified }));
    result.addToolChange(new ToolChange({ name: 'go', type: ChangeType.Added }));
    expect(result.packageChanges).toHaveLength(1);
    expect(result.envChanges).toHaveLength(1);
    expect(result.fileChanges).toHaveLength(1);
    expect(result.toolChanges).toHaveLength(1);
  });

  it('DiffResultSummary', () => {
    const result = new DiffResult();
    result.addPackageChange(new PackageChange({ name: 'curl', type: ChangeType.Added }));
    result.addPackageChange(new PackageChange({ name: 'vim', type: ChangeType.Removed }));
    result.addEnvChange(new EnvChange({ name: 'PATH', type: ChangeType.Modified }));
    const summary = result.summary();
    expect(summary).toContain('package');
    expect(summary).toContain('environment');
    expect(summary).toBe('2 package changes (+1/-1/~0), 1 environment changes (+0/-0/~1)');
  });

  it('DiffResultSummaryNoChanges', () => {
    expect(new DiffResult().summary()).toContain('No changes');
  });

  it('DiffPackages', () => {
    const changes = diffPackages(
      [new PackageInfo('curl', '7.68.0'), new PackageInfo('vim', '8.0'), new PackageInfo('git', '2.25')],
      [new PackageInfo('curl', '7.68.0'), new PackageInfo('git', '2.30'), new PackageInfo('wget', '1.20')],
    );
    expect(changes).toHaveLength(3);
    const byName = new Map(changes.map((c) => [c.name, c]));
    expect(byName.get('vim')?.type).toBe(ChangeType.Removed);
    expect(byName.get('git')?.type).toBe(ChangeType.Modified);
    expect(byName.get('git')?.oldVersion).toBe('2.25');
    expect(byName.get('git')?.newVersion).toBe('2.30');
    expect(byName.get('wget')?.type).toBe(ChangeType.Added);
  });

  it('DiffEnvVars', () => {
    const changes = diffEnvVars(
      { PATH: '/usr/bin', HOME: '/root', OLD_VAR: 'old_value' },
      { PATH: '/usr/bin:/usr/local/bin', HOME: '/root', NEW_VAR: 'new_value' },
    );
    expect(changes).toHaveLength(3);
    const byName = new Map(changes.map((c) => [c.name, c]));
    expect(byName.get('OLD_VAR')?.type).toBe(ChangeType.Removed);
    expect(byName.get('PATH')?.type).toBe(ChangeType.Modified);
    expect(byName.get('NEW_VAR')?.type).toBe(ChangeType.Added);
  });

  it('DiffFiles', () => {
    const changes = diffFiles(
      [
        new FileInfo('/etc/hosts', 'abc123'),
        new FileInfo('/etc/passwd', 'def456'),
        new FileInfo('/etc/oldfile', 'ghi789'),
      ],
      [
        new FileInfo('/etc/hosts', 'abc123'),
        new FileInfo('/etc/passwd', 'xyz999'),
        new FileInfo('/etc/newfile', 'jkl012'),
      ],
    );
    expect(changes).toHaveLength(3);
    const byPath = new Map(changes.map((c) => [c.path, c]));
    expect(byPath.get('/etc/oldfile')?.type).toBe(ChangeType.Removed);
    expect(byPath.get('/etc/passwd')?.type).toBe(ChangeType.Modified);
    expect(byPath.get('/etc/newfile')?.type).toBe(ChangeType.Added);
  });

  it('DiffTools', () => {
    const changes = diffTools(
      [new ToolInfo('go', '1.20'), new ToolInfo('node', '18.0'), new ToolInfo('python', '3.10')],
      [new ToolInfo('go', '1.21'), new ToolInfo('node', '18.0'), new ToolInfo('rust', '1.70')],
    );
    expect(changes).toHaveLength(3);
    const byName = new Map(changes.map((c) => [c.name, c]));
    expect(byName.get('python')?.type).toBe(ChangeType.Removed);
    expect(byName.get('go')?.type).toBe(ChangeType.Modified);
    expect(byName.get('rust')?.type).toBe(ChangeType.Added);
  });

  it('DiffDisplay', () => {
    const result = new DiffResult();
    result.addPackageChange(new PackageChange({ name: 'curl', type: ChangeType.Added, newVersion: '7.68.0' }));
    result.addEnvChange(
      new EnvChange({
        name: 'PATH',
        type: ChangeType.Modified,
        oldValue: '/usr/bin',
        newValue: '/usr/bin:/usr/local/bin',
      }),
    );
    const output = new DiffDisplay().format(result);
    expect(output).toContain('Packages');
    expect(output).toContain('curl');
    expect(output).toContain('Environment');
    expect(output).toContain('PATH');
    expect(output).toBe(
      '=== Packages ===\n+ curl (7.68.0)\n\n=== Environment ===\n~ PATH: /usr/bin -> /usr/bin:/usr/local/bin\n\n',
    );
  });

  it('DiffDisplayNoChanges', () => {
    expect(new DiffDisplay().format(new DiffResult())).toContain('No changes');
  });

  it('BaselineNew', () => {
    expect(new Baseline()).toBeDefined();
  });

  it('BaselineSetGet', () => {
    const baseline = new Baseline();
    baseline.packages = [new PackageInfo('curl', '7.68.0')];
    baseline.envVars = { PATH: '/usr/bin' };
    baseline.files = [new FileInfo('/etc/hosts', 'abc123')];
    baseline.tools = [new ToolInfo('go', '1.20')];
    expect(baseline.packages).toHaveLength(1);
    expect(baseline.envVars.PATH).toBe('/usr/bin');
    expect(baseline.files).toHaveLength(1);
    expect(baseline.tools).toHaveLength(1);
  });

  it('PackageInfoString', () => {
    expect(new PackageInfo('curl', '7.68.0').toString()).toBe('curl (7.68.0)');
  });

  it('ToolInfoString', () => {
    expect(new ToolInfo('go', '1.21', '/usr/local/go/bin/go').toString()).toBe('go (1.21)');
  });

  it('FileInfoString', () => {
    expect(new FileInfo('/etc/hosts', 'abc123').toString()).toBe('/etc/hosts [abc123]');
  });

  it('Diff requires a Docker client', async () => {
    await expect(new Differ(null).diff('abc', new Baseline())).rejects.toThrow('no Docker client available');
    const result = await new Differ({} as DockerClient).diff('abc', new Baseline());
    expect(result.hasChanges()).toBe(false);
  });
});
