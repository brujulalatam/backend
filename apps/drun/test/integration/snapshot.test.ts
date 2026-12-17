import { describe, expect, it } from 'vitest';
import {
  dockerReady,
  INTEGRATION_TIMEOUT,
  project,
  runDrun,
  runDrunExpectError,
  runDrunOutput,
} from '@test/support/integration';

/** Port of test/integration/snapshot_test.go (needs DRUN_INTEGRATION=1, Docker and a built CLI). */
describe.skipIf(!dockerReady)('integration: snapshots', { timeout: INTEGRATION_TIMEOUT }, () => {
  it('saves and restores container state', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'touch', '/tmp/before-snapshot');
    runDrun(dir, 'snapshot', 'create', 'test-snap');

    runDrun(dir, 'run', 'rm', '/tmp/before-snapshot');
    runDrun(dir, 'run', 'touch', '/tmp/after-snapshot');

    let result = runDrunOutput(dir, 'run', 'ls', '/tmp/before-snapshot');
    expect(result.exitCode, 'before-snapshot should be deleted').not.toBe(0);
    expect(result.output).toContain('No such file');
    expect(runDrun(dir, 'run', 'ls', '/tmp/after-snapshot')).toContain('after-snapshot');

    runDrun(dir, 'snapshot', 'restore', 'test-snap');

    expect(runDrun(dir, 'run', 'ls', '/tmp/before-snapshot')).toContain('before-snapshot');
    result = runDrunOutput(dir, 'run', 'ls', '/tmp/after-snapshot');
    expect(result.exitCode, 'after-snapshot should not exist after restore').not.toBe(0);
    expect(result.output).toContain('No such file');

    runDrun(dir, 'snapshot', 'delete', 'test-snap');
  });

  it('lists snapshots', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');
    runDrun(dir, 'snapshot', 'create', 'snap1');
    runDrun(dir, 'snapshot', 'create', 'snap2');

    const out = runDrun(dir, 'snapshot', 'list');
    expect(out).toContain('snap1');
    expect(out).toContain('snap2');

    runDrun(dir, 'snapshot', 'delete', 'snap1');
    runDrun(dir, 'snapshot', 'delete', 'snap2');
  });

  it('deletes a snapshot', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');
    runDrun(dir, 'snapshot', 'create', 'to-delete');
    expect(runDrun(dir, 'snapshot', 'list')).toContain('to-delete');

    runDrun(dir, 'snapshot', 'delete', 'to-delete');
    expect(runDrun(dir, 'snapshot', 'list')).not.toContain('to-delete');
  });

  it('accepts a comment', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');
    runDrun(dir, 'snapshot', 'create', '-m', 'Test snapshot comment', 'commented-snap');
    expect(runDrun(dir, 'snapshot', 'list')).toContain('commented-snap');
    runDrun(dir, 'snapshot', 'delete', 'commented-snap');
  });

  it('fails to restore a missing snapshot', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');
    const out = runDrunExpectError(dir, 'snapshot', 'restore', 'nonexistent-snapshot');
    expect(
      out.includes('not found') || out.includes('error') || out.includes('Error'),
      `expected error about snapshot not found, got: ${out}`,
    ).toBe(true);
  });
});
