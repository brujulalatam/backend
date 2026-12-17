import { describe, expect, it } from 'vitest';
import { Script, resolveComposite } from '@/config/scripts';

describe('Script', () => {
  it('validates a command script', () => {
    expect(() => new Script({ command: 'go test ./...', description: 'Run tests' }).validate('test')).not.toThrow();
  });

  it('validates a composite script', () => {
    expect(() =>
      new Script({ composite: ['lint', 'test', 'build'], description: 'Full CI' }).validate('ci'),
    ).not.toThrow();
  });

  it('rejects a script without command or composite', () => {
    expect(() => new Script({ description: 'Empty script' }).validate('empty')).toThrow(
      'config error in scripts.empty: script must have either command or composite',
    );
  });

  it('rejects a script with both command and composite', () => {
    expect(() => new Script({ command: 'go test', composite: ['lint', 'build'] }).validate('invalid')).toThrow(
      /cannot have both command and composite/,
    );
  });

  it('rejects an invalid port', () => {
    expect(() => new Script({ command: 'go run .', ports: ['invalid'] }).validate('dev')).toThrow(/ports/);
  });

  it('reports composite scripts', () => {
    expect(new Script({ command: 'echo' }).isComposite()).toBe(false);
    expect(new Script({ composite: ['a', 'b'] }).isComposite()).toBe(true);
  });

  it('builds the command with arguments', () => {
    const script = new Script({ command: 'go test' });
    expect(script.getCommand()).toBe('go test');
    expect(script.getCommand([])).toBe('go test');
    expect(script.getCommand(['-v'])).toBe('go test -v');
    expect(script.getCommand(['-v', './...'])).toBe('go test -v ./...');
  });

  it('returns no command for a composite script', () => {
    expect(new Script({ composite: ['a', 'b'] }).getCommand()).toBe('');
  });
});

describe('resolveComposite', () => {
  it('resolves a simple script', () => {
    const execs = resolveComposite({ test: new Script({ command: 'go test ./...' }) }, 'test');
    expect(execs).toHaveLength(1);
    expect(execs[0]?.name).toBe('test');
    expect(execs[0]?.command).toBe('go test ./...');
  });

  it('passes arguments', () => {
    const execs = resolveComposite({ test: new Script({ command: 'go test' }) }, 'test', ['-v', './...']);
    expect(execs[0]?.command).toBe('go test -v ./...');
  });

  it('resolves multiple children in order', () => {
    const execs = resolveComposite(
      {
        lint: new Script({ command: 'golangci-lint run' }),
        test: new Script({ command: 'go test ./...' }),
        build: new Script({ command: 'go build ./...' }),
        ci: new Script({ composite: ['lint', 'test', 'build'] }),
      },
      'ci',
    );
    expect(execs.map((e) => e.name)).toEqual(['lint', 'test', 'build']);
  });

  it('passes arguments only to the last child', () => {
    const execs = resolveComposite(
      {
        lint: new Script({ command: 'golangci-lint run' }),
        test: new Script({ command: 'go test' }),
        ci: new Script({ composite: ['lint', 'test'] }),
      },
      'ci',
      ['-v'],
    );
    expect(execs[0]?.command).toBe('golangci-lint run');
    expect(execs[1]?.command).toBe('go test -v');
  });

  it('rejects unknown scripts', () => {
    expect(() => resolveComposite({ ci: new Script({ composite: ['nonexistent'] }) }, 'ci')).toThrow(/unknown script/);
  });

  it('rejects circular references', () => {
    expect(() =>
      resolveComposite({ a: new Script({ composite: ['b'] }), b: new Script({ composite: ['a'] }) }, 'a'),
    ).toThrow(/circular reference/);
  });

  it('resolves nested composites', () => {
    const execs = resolveComposite(
      {
        unit: new Script({ command: 'go test -short ./...' }),
        integration: new Script({ command: 'go test -tags=integration ./...' }),
        test: new Script({ composite: ['unit', 'integration'] }),
        lint: new Script({ command: 'golangci-lint run' }),
        ci: new Script({ composite: ['lint', 'test'] }),
      },
      'ci',
    );
    expect(execs.map((e) => e.name)).toEqual(['lint', 'unit', 'integration']);
  });

  it('preserves script metadata', () => {
    const execs = resolveComposite(
      { dev: new Script({ command: 'go run .', ports: ['8080:8080'], env: ['DEBUG=true'], workdir: '/app' }) },
      'dev',
    );
    expect(execs[0]?.ports).toEqual(['8080:8080']);
    expect(execs[0]?.env).toEqual(['DEBUG=true']);
    expect(execs[0]?.workdir).toBe('/app');
  });
});
