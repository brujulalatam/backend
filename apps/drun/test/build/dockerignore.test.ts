import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchesPattern, parseDockerignore } from '@/build/dockerignore';
import { tempDir, tempFileInDir } from '@test/support/testutil';

describe('parseDockerignore', () => {
  it('TestParseDockerignoreEmpty', () => {
    expect(parseDockerignore(tempDir())).toEqual([]);
  });

  it('TestParseDockerignoreComments', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.dockerignore', '# This is a comment\nnode_modules\n# Another comment\n.git\n');
    expect(parseDockerignore(dir)).toEqual(['node_modules', '.git']);
  });

  it('TestParseDockerignoreEmptyLines', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.dockerignore', 'node_modules\n\n.git\n\nvendor\n');
    expect(parseDockerignore(dir)).toEqual(['node_modules', '.git', 'vendor']);
  });

  it('TestParseDockerignoreWhitespace', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.dockerignore', '  node_modules\n\t.git\nvendor\n');
    expect(parseDockerignore(dir)).toEqual(['node_modules', '.git', 'vendor']);
  });

  it('TestParseDockerignoreNegation', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.dockerignore', '*.log\n!important.log\n');
    expect(parseDockerignore(dir)).toEqual(['*.log', '!important.log']);
  });

  it('handles CRLF line endings', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.dockerignore', 'node_modules\r\n*.log\r\n');
    expect(parseDockerignore(dir)).toEqual(['node_modules', '*.log']);
  });

  it('TestParseDockerignorePath', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.dockerignore', 'node_modules\n');
    expect(existsSync(join(dir, '.dockerignore'))).toBe(true);
    expect(parseDockerignore(dir)).toContain('node_modules');
  });
});

describe('matchesPattern', () => {
  it('TestMatchesPatternExact', () => {
    const patterns = ['node_modules', '.git', 'vendor'];
    expect(matchesPattern('node_modules', patterns)).toBe(true);
    expect(matchesPattern('.git', patterns)).toBe(true);
    expect(matchesPattern('vendor', patterns)).toBe(true);
    expect(matchesPattern('src', patterns)).toBe(false);
    expect(matchesPattern('main.go', patterns)).toBe(false);
  });

  it('TestMatchesPatternWildcardStar', () => {
    const patterns = ['*.log', '*.tmp'];
    expect(matchesPattern('debug.log', patterns)).toBe(true);
    expect(matchesPattern('error.log', patterns)).toBe(true);
    expect(matchesPattern('cache.tmp', patterns)).toBe(true);
    expect(matchesPattern('main.go', patterns)).toBe(false);
    expect(matchesPattern('README.md', patterns)).toBe(false);
  });

  it('TestMatchesPatternDoubleStar', () => {
    const patterns = ['**/cache', '**/*.log'];
    for (const path of ['cache', 'tmp/cache', 'a/b/c/cache', 'debug.log', 'logs/debug.log', 'a/b/debug.log']) {
      expect(matchesPattern(path, patterns), path).toBe(true);
    }
  });

  it('TestMatchesPatternDirectory', () => {
    const patterns = ['build/', 'dist/'];
    expect(matchesPattern('build', patterns)).toBe(true);
    expect(matchesPattern('dist', patterns)).toBe(true);
    expect(matchesPattern('build/', patterns)).toBe(true);
  });

  it('TestMatchesPatternNested', () => {
    const patterns = ['vendor/github.com'];
    expect(matchesPattern('vendor/github.com', patterns)).toBe(true);
    expect(matchesPattern('vendor', patterns)).toBe(false);
    expect(matchesPattern('github.com', patterns)).toBe(false);
  });

  it('TestMatchesPatternNegation', () => {
    const patterns = ['*.log', '!important.log'];
    expect(matchesPattern('debug.log', patterns)).toBe(true);
    expect(matchesPattern('error.log', patterns)).toBe(true);
    expect(matchesPattern('important.log', patterns)).toBe(false);
  });

  it('TestMatchesPatternQuestionMark', () => {
    const patterns = ['file?.txt'];
    expect(matchesPattern('file1.txt', patterns)).toBe(true);
    expect(matchesPattern('fileA.txt', patterns)).toBe(true);
    expect(matchesPattern('file12.txt', patterns)).toBe(false);
    expect(matchesPattern('file.txt', patterns)).toBe(false);
  });

  it('TestMatchesPatternSubdirectory', () => {
    const patterns = ['node_modules'];
    expect(matchesPattern('node_modules', patterns)).toBe(true);
    expect(matchesPattern('frontend/node_modules', patterns)).toBe(true);
    expect(matchesPattern('packages/ui/node_modules', patterns)).toBe(true);
  });

  it('TestMatchesPatternEmpty', () => {
    expect(matchesPattern('anything', [])).toBe(false);
    expect(matchesPattern('.git', [])).toBe(false);
  });

  it('TestMatchesPatternRelativePath', () => {
    expect(matchesPattern('local', ['./local'])).toBe(true);
  });

  it('TestMatchesPatternComplexNegation', () => {
    const patterns = ['*.log', '!important.log', 'debug.log'];
    expect(matchesPattern('error.log', patterns)).toBe(true);
    expect(matchesPattern('important.log', patterns)).toBe(false);
    expect(matchesPattern('debug.log', patterns)).toBe(true);
  });

  it('matches prefix/**/suffix and prefix/** patterns', () => {
    expect(matchesPattern('src/a/b/test.tmp', ['src/**/*.tmp'])).toBe(true);
    expect(matchesPattern('lib/a/test.tmp', ['src/**/*.tmp'])).toBe(false);
    expect(matchesPattern('dist/x/y', ['dist/**'])).toBe(true);
    expect(matchesPattern('dist', ['dist/**'])).toBe(true);
    expect(matchesPattern('distro', ['dist/**'])).toBe(false);
  });

  it('TestIsExcludedByDockerignore', () => {
    const dir = tempDir();
    tempFileInDir(dir, '.dockerignore', 'node_modules\n.git\n*.log\n!keep.log\n');
    const patterns = parseDockerignore(dir);
    tempFileInDir(dir, 'main.go', 'package main');
    tempFileInDir(dir, 'debug.log', 'log content');
    tempFileInDir(dir, 'keep.log', 'important log');

    expect(matchesPattern('node_modules', patterns)).toBe(true);
    expect(matchesPattern('.git', patterns)).toBe(true);
    expect(matchesPattern('debug.log', patterns)).toBe(true);
    expect(matchesPattern('keep.log', patterns)).toBe(false);
    expect(matchesPattern('main.go', patterns)).toBe(false);
  });
});
