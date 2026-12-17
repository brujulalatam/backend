import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dockerReady, INTEGRATION_TIMEOUT, project, runDrun, runDrunExpectError } from '@test/support/integration';

/** Port of test/integration/presets_test.go (needs DRUN_INTEGRATION=1, Docker and a built CLI). */
describe.skipIf(!dockerReady)('integration: presets', { timeout: INTEGRATION_TIMEOUT }, () => {
  it('detects Go', () => {
    expect(runDrun(project('go'), 'run', 'go', 'version')).toContain('go version');
  });

  it('detects Python', () => {
    expect(runDrun(project('python'), 'run', 'python', '--version')).toContain('Python');
  });

  it('detects Node', () => {
    expect(runDrun(project('node'), 'run', 'node', '--version')).toMatch(/v\d+\.\d+/);
  });

  it('detects Rust', () => {
    expect(runDrun(project('rust'), 'run', 'rustc', '--version')).toContain('rustc');
  });

  it('lets an explicit .drun.yaml override detection', () => {
    const dir = project('go');
    writeFileSync(
      join(dir, '.drun.yaml'),
      '\nimage: "python:3.12"\nworkdir: "/workspace"\nmounts:\n  - source: "."\n    target: "/workspace"\n',
    );
    expect(runDrun(dir, 'run', 'python', '--version')).toContain('Python');
  });

  it('fails for an unknown project', () => {
    const dir = mkdtempSync(join(tmpdir(), 'drun-unknown-'));
    try {
      expect(runDrunExpectError(dir, 'run', 'echo', 'hi').length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sets the Go environment defaults', () => {
    expect(runDrun(project('go'), 'run', 'sh', '-c', 'echo $GOPROXY')).toContain('proxy.golang.org');
  });

  it('sets the Node environment defaults', () => {
    expect(runDrun(project('node'), 'run', 'sh', '-c', 'echo $NODE_ENV')).toContain('development');
  });

  it('uses /workspace as the working directory', () => {
    expect(runDrun(project('go'), 'run', 'pwd')).toContain('/workspace');
  });

  it('mounts the Go build cache', () => {
    expect(runDrun(project('go'), 'run', 'ls', '-la', '/root/.cache/go-build')).not.toContain('No such file');
  });
});
