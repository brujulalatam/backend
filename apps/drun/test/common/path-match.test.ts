import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BadPatternError, glob, pathMatch } from '@/common/path-match';
import { tempDir, tempFileInDir } from '@test/support/testutil';

// Cases from Go's path/filepath match_test.go (Unix separator).
const MATCH_CASES: Array<[string, string, boolean | 'bad']> = [
  ['abc', 'abc', true],
  ['*', 'abc', true],
  ['*c', 'abc', true],
  ['a*', 'a', true],
  ['a*', 'abc', true],
  ['a*', 'ab/c', false],
  ['a*/b', 'abc/b', true],
  ['a*/b', 'a/c/b', false],
  ['a*b*c*d*e*/f', 'axbxcxdxe/f', true],
  ['a*b*c*d*e*/f', 'axbxcxdxexxx/f', true],
  ['a*b*c*d*e*/f', 'axbxcxdxe/xxx/f', false],
  ['a*b*c*d*e*/f', 'axbxcxdxexxx/fff', false],
  ['a*b?c*x', 'abxbbxdbxebxczzx', true],
  ['a*b?c*x', 'abxbbxdbxebxczzy', false],
  ['ab[c]', 'abc', true],
  ['ab[b-d]', 'abc', true],
  ['ab[e-g]', 'abc', false],
  ['ab[^c]', 'abc', false],
  ['ab[^b-d]', 'abc', false],
  ['ab[^e-g]', 'abc', true],
  ['a\\*b', 'a*b', true],
  ['a\\*b', 'ab', false],
  ['a?b', 'a☺b', true],
  ['a[^a]b', 'a☺b', true],
  ['a???b', 'a☺b', false],
  ['a[^a][^a][^a]b', 'a☺b', false],
  ['[a-ζ]*', 'α', true],
  ['*[a-ζ]', 'A', false],
  ['a?b', 'a/b', false],
  ['a*b', 'a/b', false],
  ['[\\]a]', ']', true],
  ['[\\-]', '-', true],
  ['[x\\-]', 'x', true],
  ['[x\\-]', '-', true],
  ['[x\\-]', 'z', false],
  ['[\\-x]', 'x', true],
  ['[\\-x]', '-', true],
  ['[\\-x]', 'a', false],
  ['[]a]', ']', 'bad'],
  ['[-]', '-', 'bad'],
  ['[x-]', 'x', 'bad'],
  ['[x-]', '-', 'bad'],
  ['[x-]', 'z', 'bad'],
  ['[-x]', 'x', 'bad'],
  ['[-x]', '-', 'bad'],
  ['[-x]', 'a', 'bad'],
  ['\\', 'a', 'bad'],
  ['[a-b-c]', 'a', 'bad'],
  ['[', 'a', 'bad'],
  ['[^', 'a', 'bad'],
  ['[^bc', 'a', 'bad'],
  ['a[', 'a', 'bad'],
  ['a[', 'ab', 'bad'],
  ['a[', 'x', 'bad'],
  ['a/b[', 'x', 'bad'],
  ['*x', 'xxx', true],
];

describe('pathMatch', () => {
  it.each(MATCH_CASES)('pathMatch(%j, %j)', (pattern, name, expected) => {
    if (expected === 'bad') {
      expect(() => pathMatch(pattern, name)).toThrow(BadPatternError);
    } else {
      expect(pathMatch(pattern, name)).toBe(expected);
    }
  });
});

describe('glob', () => {
  it('matches files in a directory, sorted', () => {
    const dir = tempDir();
    tempFileInDir(dir, 'b.odin', '');
    tempFileInDir(dir, 'a.odin', '');
    tempFileInDir(dir, 'c.go', '');
    expect(glob(join(dir, '*.odin'))).toEqual([join(dir, 'a.odin'), join(dir, 'b.odin')]);
  });

  it('matches meta characters in the directory part', () => {
    const dir = tempDir();
    tempFileInDir(dir, 'src/one/main.odin', '');
    tempFileInDir(dir, 'src/two/main.odin', '');
    expect(glob(join(dir, 'src', '*', 'main.odin'))).toEqual([
      join(dir, 'src', 'one', 'main.odin'),
      join(dir, 'src', 'two', 'main.odin'),
    ]);
  });

  it('returns a literal path only when it exists', () => {
    const dir = tempDir();
    const file = tempFileInDir(dir, 'go.mod', '');
    expect(glob(file)).toEqual([file]);
    expect(glob(join(dir, 'missing'))).toEqual([]);
  });

  it('rejects a malformed pattern', () => {
    expect(() => glob(join(tempDir(), '['))).toThrow(BadPatternError);
  });
});
