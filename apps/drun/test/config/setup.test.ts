import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DepsConfig, SetupConfig, SetupStep } from '@/config/setup';
import { tempDir, tempFileInDir, writeFile } from '@test/support/testutil';

describe('SetupConfig', () => {
  it.each([
    ['empty', new SetupConfig(), false],
    ['packages', new SetupConfig({ packages: ['git'] }), true],
    ['run', new SetupConfig({ run: ['echo hello'] }), true],
    ['steps', new SetupConfig({ steps: [new SetupStep({ name: 'test', run: 'echo' })] }), true],
    ['deps_only', new SetupConfig({ deps: new DepsConfig({ command: 'npm install' }) }), false],
  ])('hasContent %s', (_name, setup, expected) => {
    expect(setup.hasContent()).toBe(expected);
  });

  it('validates packages and run commands', () => {
    expect(() =>
      new SetupConfig({ packages: ['git', 'make'], run: ['go install something'] }).validate(),
    ).not.toThrow();
  });

  it('rejects duplicate step names', () => {
    const setup = new SetupConfig({
      steps: [new SetupStep({ name: 'test', run: 'echo 1' }), new SetupStep({ name: 'test', run: 'echo 2' })],
    });
    expect(() => setup.validate()).toThrow(/duplicate step name/);
  });

  it('requires step names', () => {
    expect(() => new SetupConfig({ steps: [new SetupStep({ run: 'echo hello' })] }).validate()).toThrow(
      /name is required/,
    );
  });

  it('rejects unknown dependencies', () => {
    const setup = new SetupConfig({
      steps: [new SetupStep({ name: 'test', run: 'echo', dependsOn: ['nonexistent'] })],
    });
    expect(() => setup.validate()).toThrow('step "test" depends on unknown step "nonexistent"');
  });

  it('hashes deterministically', () => {
    const setup = new SetupConfig({ packages: ['git', 'make'], run: ['echo hello'] });
    expect(setup.hash()).toBe(setup.hash());
    expect(setup.hash()).toHaveLength(16);
  });

  it('hashes different packages differently', () => {
    expect(new SetupConfig({ packages: ['git'] }).hash()).not.toBe(new SetupConfig({ packages: ['make'] }).hash());
  });

  it('ignores package order in the hash', () => {
    expect(new SetupConfig({ packages: ['git', 'make'] }).hash()).toBe(
      new SetupConfig({ packages: ['make', 'git'] }).hash(),
    );
  });

  it('hashes trigger files', () => {
    const dir = tempDir();
    tempFileInDir(dir, 'go.mod', 'module test\n');
    tempFileInDir(dir, 'go.sum', 'checksum\n');
    const setup = new SetupConfig({
      deps: new DepsConfig({ command: 'go mod download', triggers: ['go.mod', 'go.sum'] }),
    });
    expect(setup.depsHash(dir)).toHaveLength(16);
  });

  it('skips missing trigger files', () => {
    const dir = tempDir();
    tempFileInDir(dir, 'go.mod', 'module test\n');
    const setup = new SetupConfig({
      deps: new DepsConfig({ command: 'go mod download', triggers: ['go.mod', 'go.sum'] }),
    });
    expect(setup.depsHash(dir)).not.toBe('');
  });

  it('changes the deps hash when a trigger changes', () => {
    const dir = tempDir();
    tempFileInDir(dir, 'go.mod', 'module test v1\n');
    const setup = new SetupConfig({ deps: new DepsConfig({ command: 'go mod download', triggers: ['go.mod'] }) });
    const hash1 = setup.depsHash(dir);
    writeFile(join(dir, 'go.mod'), 'module test v2\n');
    expect(setup.depsHash(dir)).not.toBe(hash1);
  });

  it('orders steps by dependencies', () => {
    const setup = new SetupConfig({
      steps: [
        new SetupStep({ name: 'a', run: 'echo a', dependsOn: ['b'] }),
        new SetupStep({ name: 'b', run: 'echo b', dependsOn: ['c'] }),
        new SetupStep({ name: 'c', run: 'echo c' }),
      ],
    });
    expect(setup.getStepsInOrder()?.map((s) => s.name)).toEqual(['c', 'b', 'a']);
  });

  it('orders independent steps', () => {
    const setup = new SetupConfig({
      steps: [new SetupStep({ name: 'a', run: 'echo a' }), new SetupStep({ name: 'b', run: 'echo b' })],
    });
    expect(setup.getStepsInOrder()).toHaveLength(2);
  });

  it('detects circular dependencies', () => {
    const setup = new SetupConfig({
      steps: [
        new SetupStep({ name: 'a', run: 'echo a', dependsOn: ['b'] }),
        new SetupStep({ name: 'b', run: 'echo b', dependsOn: ['a'] }),
      ],
    });
    expect(() => setup.getStepsInOrder()).toThrow(/circular/);
  });

  it('returns no steps when there are none', () => {
    expect(new SetupConfig().getStepsInOrder()).toBeUndefined();
  });

  it('orders a diamond', () => {
    const setup = new SetupConfig({
      steps: [
        new SetupStep({ name: 'a', run: 'echo a' }),
        new SetupStep({ name: 'b', run: 'echo b', dependsOn: ['a'] }),
        new SetupStep({ name: 'c', run: 'echo c', dependsOn: ['a'] }),
        new SetupStep({ name: 'd', run: 'echo d', dependsOn: ['b', 'c'] }),
      ],
    });
    const steps = setup.getStepsInOrder() ?? [];
    expect(steps[0]?.name).toBe('a');
    expect(steps[steps.length - 1]?.name).toBe('d');
  });
});
