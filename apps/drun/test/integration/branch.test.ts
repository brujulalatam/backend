import { describe, expect, it } from 'vitest';
import {
  containerName,
  dockerReady,
  execInContainer,
  getContainerId,
  gitCheckout,
  initGitRepo,
  INTEGRATION_TIMEOUT,
  project,
  runDrun,
  runDrunOutput,
} from '@test/support/integration';

/** Port of test/integration/branch_test.go (needs DRUN_INTEGRATION=1, Docker and a built CLI). */
describe.skipIf(!dockerReady)('integration: branch isolation', { timeout: INTEGRATION_TIMEOUT }, () => {
  it('gives every branch its own container', () => {
    const dir = project('go');
    initGitRepo(dir);
    gitCheckout(dir, 'main');
    runDrun(dir, 'run', 'touch', '/tmp/main-marker');

    gitCheckout(dir, 'feature');
    const result = runDrunOutput(dir, 'run', 'ls', '/tmp/main-marker');
    expect(result.exitCode, 'file should not exist in the feature branch container').not.toBe(0);
    expect(result.output).toContain('No such file');
  });

  it('restores the branch container when switching back', () => {
    const dir = project('go');
    initGitRepo(dir);
    gitCheckout(dir, 'main');
    runDrun(dir, 'run', 'touch', '/tmp/main-marker');

    gitCheckout(dir, 'feature');
    runDrun(dir, 'run', 'touch', '/tmp/feature-marker');

    gitCheckout(dir, 'main');
    expect(runDrun(dir, 'run', 'ls', '/tmp/main-marker')).toContain('main-marker');

    const result = runDrunOutput(dir, 'run', 'ls', '/tmp/feature-marker');
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('No such file');
  });

  it('includes the branch in the container name', () => {
    const dir = project('go');
    initGitRepo(dir);
    gitCheckout(dir, 'test-branch');
    runDrun(dir, 'run', 'echo', 'hello');

    const id = getContainerId(`${containerName(dir)}-test-branch`);
    expect(id, 'container should be created').not.toBe('');
    expect(execInContainer(id, 'hostname').output).not.toBe('');
  });

  it('handles slashes in branch names', () => {
    const dir = project('go');
    initGitRepo(dir);
    gitCheckout(dir, 'feature/my-feature');
    expect(runDrun(dir, 'run', 'echo', 'works')).toContain('works');
  });

  it('works without a git repository', () => {
    const dir = project('go');
    expect(runDrun(dir, 'run', 'echo', 'hello')).toContain('hello');
  });
});
