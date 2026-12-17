import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dockerReady, INTEGRATION_TIMEOUT, project, runDrun, runDrunExpectError } from '@test/support/integration';

/** Port of test/integration/shell_test.go (needs DRUN_INTEGRATION=1, Docker and a built CLI). */
describe.skipIf(!dockerReady)('integration: drun run', { timeout: INTEGRATION_TIMEOUT }, () => {
  it('creates a container', () => {
    const dir = project('go');
    expect(runDrun(dir, 'run', 'echo', 'hello')).toContain('hello');
  });

  it('keeps the container between commands', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'touch', '/tmp/testfile');
    expect(runDrun(dir, 'run', 'ls', '/tmp/testfile')).toContain('testfile');
  });

  it('mounts the project directory', () => {
    const dir = project('go');
    writeFileSync(join(dir, 'testfile.txt'), 'test content');
    expect(runDrun(dir, 'run', 'cat', '/workspace/testfile.txt')).toContain('test content');
  });

  it('execs into the existing container instead of creating a new one', () => {
    const dir = project('go');
    runDrun(dir, 'run', 'echo', 'init');
    const start = Date.now();
    runDrun(dir, 'run', 'echo', 'fast');
    // Go allowed 2 s for its native binary; Node + Nest start-up adds about a second.
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it('runs a command', () => {
    const dir = project('go');
    expect(runDrun(dir, 'run', 'go', 'version')).toContain('go version');
  });

  it('uses the project root as the working directory', () => {
    const dir = project('go');
    expect(runDrun(dir, 'run', 'pwd').trim()).toContain('/workspace');
  });

  it('applies the preset environment', () => {
    const dir = project('go');
    expect(runDrun(dir, 'run', 'sh', '-c', 'echo $CGO_ENABLED')).toContain('0');
  });

  it('fails without a config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'drun-empty-'));
    try {
      const out = runDrunExpectError(dir, 'run', 'echo', 'hi');
      expect(out.includes('config') || out.includes('detect'), `expected error about missing config, got: ${out}`).toBe(
        true,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes custom env vars with -e', () => {
    const dir = project('go');
    expect(runDrun(dir, '-e', 'MY_VAR=hello', 'run', 'sh', '-c', 'echo $MY_VAR')).toContain('hello');
  });
});
