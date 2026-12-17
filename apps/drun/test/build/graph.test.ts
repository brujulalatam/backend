import { describe, expect, it } from 'vitest';
import { Graph, newStep, Step } from '@/build/graph';

function indexOf(steps: Step[], name: string): number {
  return steps.findIndex((step) => step.name === name);
}

describe('Graph', () => {
  it('TestGraphAddStep', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'build', run: 'go build .' }));
    expect(g.len()).toBe(1);
  });

  it('TestGraphAddDuplicateStep', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'build', run: 'go build .' }));
    expect(() => g.addStep(new Step({ name: 'build', run: 'go build -v .' }))).toThrow('duplicate');
  });

  it('TestGraphTopologicalSortNoDeps', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'a', run: 'cmd a' }));
    g.addStep(new Step({ name: 'b', run: 'cmd b' }));
    g.addStep(new Step({ name: 'c', run: 'cmd c' }));
    expect(g.topologicalSort()).toHaveLength(3);
  });

  it('TestGraphTopologicalSortWithDeps', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'test', run: 'go test', dependsOn: ['build'] }));
    g.addStep(new Step({ name: 'build', run: 'go build', dependsOn: ['codegen'] }));
    g.addStep(new Step({ name: 'codegen', run: 'go generate' }));

    const sorted = g.topologicalSort();
    expect(sorted).toHaveLength(3);
    expect(indexOf(sorted, 'codegen')).toBeLessThan(indexOf(sorted, 'build'));
    expect(indexOf(sorted, 'build')).toBeLessThan(indexOf(sorted, 'test'));
  });

  it('TestGraphTopologicalSortDiamond', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'a', run: 'cmd a' }));
    g.addStep(new Step({ name: 'b', run: 'cmd b', dependsOn: ['a'] }));
    g.addStep(new Step({ name: 'c', run: 'cmd c', dependsOn: ['a'] }));
    g.addStep(new Step({ name: 'd', run: 'cmd d', dependsOn: ['b', 'c'] }));

    const sorted = g.topologicalSort();
    expect(sorted).toHaveLength(4);
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => indexOf(sorted, name)) as [number, number, number, number];
    expect(a).toBeLessThan(b);
    expect(a).toBeLessThan(c);
    expect(b).toBeLessThan(d);
    expect(c).toBeLessThan(d);
  });

  it('TestGraphCycleDetection', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'a', run: 'cmd a', dependsOn: ['c'] }));
    g.addStep(new Step({ name: 'b', run: 'cmd b', dependsOn: ['a'] }));
    g.addStep(new Step({ name: 'c', run: 'cmd c', dependsOn: ['b'] }));
    expect(() => g.detectCycle()).toThrow('cycle');
  });

  it('TestGraphCycleDetectionNoCycle', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'a', run: 'cmd a' }));
    g.addStep(new Step({ name: 'b', run: 'cmd b', dependsOn: ['a'] }));
    g.addStep(new Step({ name: 'c', run: 'cmd c', dependsOn: ['b'] }));
    expect(() => g.detectCycle()).not.toThrow();
  });

  it('TestGraphTopologicalSortWithCycle', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'a', run: 'cmd a', dependsOn: ['b'] }));
    g.addStep(new Step({ name: 'b', run: 'cmd b', dependsOn: ['a'] }));
    expect(() => g.topologicalSort()).toThrow('cycle');
  });

  it('TestGraphInvalidateDownstream', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'deps', run: 'go mod download' }));
    g.addStep(new Step({ name: 'build', run: 'go build', dependsOn: ['deps'] }));
    g.addStep(new Step({ name: 'test', run: 'go test', dependsOn: ['build'] }));

    const invalidated = g.invalidateDownstream('deps');
    expect(invalidated).toContain('build');
    expect(invalidated).toContain('test');
    expect(invalidated).toHaveLength(2);
  });

  it('TestGraphInvalidateDownstreamSingle', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'a', run: 'cmd a' }));
    g.addStep(new Step({ name: 'b', run: 'cmd b' }));
    expect(g.invalidateDownstream('a')).toEqual([]);
  });

  it('TestGraphInvalidateDownstreamMultipleBranches', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'a', run: 'cmd a' }));
    g.addStep(new Step({ name: 'b', run: 'cmd b', dependsOn: ['a'] }));
    g.addStep(new Step({ name: 'c', run: 'cmd c', dependsOn: ['a'] }));
    g.addStep(new Step({ name: 'd', run: 'cmd d', dependsOn: ['b', 'c'] }));

    const invalidated = g.invalidateDownstream('a');
    expect(invalidated).toContain('b');
    expect(invalidated).toContain('c');
    expect(invalidated).toContain('d');
    expect(invalidated).toHaveLength(3);
  });

  it('marks invalidated steps dirty', () => {
    const g = new Graph();
    const build = new Step({ name: 'build', run: 'go build', dependsOn: ['deps'] });
    g.addStep(new Step({ name: 'deps', run: 'go mod download' }));
    g.addStep(build);
    build.markClean();
    g.invalidateDownstream('deps');
    expect(build.isDirty()).toBe(true);
  });

  it('TestGraphGetStep', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'build', run: 'go build' }));
    const got = g.getStep('build');
    expect(got).toBeDefined();
    expect(got?.run).toBe('go build');
  });

  it('TestGraphGetStepNotFound', () => {
    expect(new Graph().getStep('nonexistent')).toBeUndefined();
  });

  it('TestGraphUnknownDependency', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'build', run: 'go build', dependsOn: ['nonexistent'] }));
    expect(() => g.topologicalSort()).toThrow('unknown dependency "nonexistent" for step "build"');
  });

  it('TestGraphEmpty', () => {
    expect(new Graph().topologicalSort()).toEqual([]);
  });

  it('TestGraphSelfReference', () => {
    const g = new Graph();
    g.addStep(new Step({ name: 'a', run: 'cmd a', dependsOn: ['a'] }));
    expect(() => g.detectCycle()).toThrow('cycle detected: a -> a');
  });
});

describe('Step', () => {
  it('TestStepIsDirty', () => {
    const step = newStep('build', 'go build');
    expect(step.isDirty()).toBe(true);
    step.markClean();
    expect(step.isDirty()).toBe(false);
    step.markDirty();
    expect(step.isDirty()).toBe(true);
  });

  it('TestStepHash', () => {
    const hash1 = new Step({ name: 'build', run: 'go build .', dependsOn: ['deps'] }).hash();
    expect(hash1).toHaveLength(16);
    const hash2 = new Step({ name: 'build', run: 'go build -v .', dependsOn: ['deps'] }).hash();
    expect(hash1).not.toBe(hash2);
  });

  it('TestStepHashConsistent', () => {
    const step = new Step({ name: 'build', run: 'go build .', dependsOn: ['deps'] });
    expect(step.hash()).toBe(step.hash());
  });
});
