import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Mapper, PathNotMappedError, withHostRoot, withWorkdir } from '@/pathmap/pathmap';
import { tempDir } from '@test/support/testutil';

/**
 * Host paths such as `/Users/dev/project` are resolved with the platform's rules, so on Windows
 * they become `C:\Users\dev\project`; expected host paths go through `resolve()` for that reason.
 */
describe('pathmap', () => {
  it('MapWorkingDir', () => {
    const dir = tempDir();
    const mapper = new Mapper([{ source: dir, target: '/workspace' }]);
    expect(mapper.toContainer(join(dir, 'main.go'))).toBe('/workspace/main.go');
  });

  it('MapSubdirectory', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace' }]);
    expect(mapper.toContainer('/Users/dev/project/cmd/app/main.go')).toBe('/workspace/cmd/app/main.go');
  });

  it('MapOutsideMount', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace' }]);
    expect(() => mapper.toContainer('/Users/dev/other/file.go')).toThrow(PathNotMappedError);
  });

  it('MapWithMultipleMounts', () => {
    const home = homedir();
    const mapper = new Mapper([
      { source: '/Users/dev/project', target: '/workspace' },
      { source: join(home, '.cache/go'), target: '/go/pkg/mod' },
    ]);
    expect(mapper.toContainer('/Users/dev/project/main.go')).toBe('/workspace/main.go');
    expect(mapper.toContainer(join(home, '.cache/go/pkg/mod/github.com'))).toBe('/go/pkg/mod/pkg/mod/github.com');
  });

  it('MapMountPriority', () => {
    const mapper = new Mapper([
      { source: '/Users/dev', target: '/home/dev' },
      { source: '/Users/dev/project', target: '/workspace' },
    ]);
    expect(mapper.toContainer('/Users/dev/project/main.go')).toBe('/workspace/main.go');
    expect(mapper.toContainer('/Users/dev/other/file.go')).toBe('/home/dev/other/file.go');
  });

  it('ToHost', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace' }]);
    expect(mapper.toHost('/workspace/cmd/main.go')).toBe(resolve('/Users/dev/project/cmd/main.go'));
  });

  it('ToHostOutsideMount', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace' }]);
    expect(() => mapper.toHost('/etc/passwd')).toThrow(PathNotMappedError);
  });

  it('IsInMount', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace' }]);
    expect(mapper.isInMount('/Users/dev/project/main.go')).toBe(true);
    expect(mapper.isInMount('/Users/dev/project')).toBe(true);
    expect(mapper.isInMount('/Users/dev/other/main.go')).toBe(false);
  });

  it('RelativeToWorkdir', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace' }], withWorkdir('/workspace'));
    expect(mapper.relativeToWorkdir('/workspace/cmd/main.go')).toBe('cmd/main.go');
  });

  it('MapTildeExpansion', () => {
    const mapper = new Mapper([{ source: '~/.cache/go', target: '/go/pkg/mod' }]);
    expect(mapper.toContainer(join(homedir(), '.cache/go/module'))).toBe('/go/pkg/mod/module');
  });

  it('MapDotExpansion', () => {
    const mapper = new Mapper([{ source: '.', target: '/workspace' }]);
    expect(mapper.toContainer(join(process.cwd(), 'main.go'))).toBe('/workspace/main.go');
  });

  it('MapperWithWorkdir', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace' }], withWorkdir('/app'));
    expect(mapper.workdir()).toBe('/app');
  });

  it('MapperWithHostRoot', () => {
    const mapper = new Mapper(
      [{ source: '/Users/dev/project', target: '/workspace' }],
      withHostRoot('/Users/dev/project'),
    );
    expect(mapper.toContainer('cmd/main.go')).toBe('/workspace/cmd/main.go');
  });

  it('MapRootMount', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace' }]);
    expect(mapper.toContainer('/Users/dev/project')).toBe('/workspace');
  });

  it('ToHostRootMount', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace' }]);
    expect(mapper.toHost('/workspace')).toBe(resolve('/Users/dev/project'));
  });

  it('MapperNoMounts', () => {
    expect(() => new Mapper(null).toContainer('/some/path')).toThrow(PathNotMappedError);
  });

  it('MapperEmptyMounts', () => {
    expect(() => new Mapper([]).toContainer('/some/path')).toThrow(PathNotMappedError);
  });

  it('Mount targets are cleaned and relativeToWorkdir handles edge cases', () => {
    const mapper = new Mapper([{ source: '/Users/dev/project', target: '/workspace/' }], withWorkdir('/workspace'));
    expect(mapper.toContainer('/Users/dev/project/a.txt')).toBe('/workspace/a.txt');
    expect(mapper.toHost('/workspace/')).toBe(resolve('/Users/dev/project'));
    expect(mapper.relativeToWorkdir('/workspace')).toBe('.');
    expect(mapper.relativeToWorkdir('/etc/hosts')).toBe('../etc/hosts');
    expect(() => mapper.relativeToWorkdir('relative/path')).toThrow(
      "Rel: can't make relative/path relative to /workspace",
    );
    expect(new Mapper([]).relativeToWorkdir('/x')).toBe('/x');
  });
});
