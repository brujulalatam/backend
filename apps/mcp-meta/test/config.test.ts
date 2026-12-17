import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { FlagError, flagDefaults, newConfig, parseConfig, usage, validateConfig, type Config, type Transport } from '@/config/config';

// Go: internal/config/config_test.go.
function parse(args: string[]): { cfg?: Config; err?: Error; stderr: string } {
  const sink = new PassThrough();
  let stderr = '';
  sink.on('data', (c: Buffer) => (stderr += c.toString()));
  try {
    const cfg = parseConfig(args, sink);
    return { cfg, stderr };
  } catch (err) {
    return { err: err as Error, stderr };
  }
}

function cfgWith(overrides: Partial<Config>): Config {
  return { ...newConfig(), manifestsPath: '', transport: '', port: 0, logLevel: '', ...overrides };
}

describe('config', () => {
  it('New has the Go defaults', () => {
    const cfg = newConfig();
    expect(cfg.manifestsPath).toBe('./manifests');
    expect(cfg.transport).toBe('stdio');
    expect(cfg.port).toBe(3000);
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.logLevel).toBe('info');
    expect(cfg.logJson).toBe(false);
    expect(cfg.validateOnly).toBe(false);
  });

  it.each<[string, string[], (c: Config) => boolean]>([
    ['empty args uses defaults', [], (c) => c.manifestsPath === './manifests' && c.transport === 'stdio' && c.port === 3000],
    ['manifests long flag', ['--manifests', '/custom/path'], (c) => c.manifestsPath === '/custom/path'],
    ['manifests short flag', ['-m', '/short/path'], (c) => c.manifestsPath === '/short/path'],
    ['transport sse long', ['--transport', 'sse'], (c) => c.transport === 'sse'],
    ['transport sse short', ['-t', 'sse'], (c) => c.transport === 'sse'],
    ['port long', ['--port', '8080'], (c) => c.port === 8080],
    ['port short', ['-p', '9000'], (c) => c.port === 9000],
    ['host', ['--host', '0.0.0.0'], (c) => c.host === '0.0.0.0'],
    ['log level long', ['--log-level', 'debug'], (c) => c.logLevel === 'debug'],
    ['log level short', ['-l', 'error'], (c) => c.logLevel === 'error'],
    ['log json long', ['--log-json'], (c) => c.logJson],
    ['log json short', ['-j'], (c) => c.logJson],
    ['validate', ['--validate'], (c) => c.validateOnly],
    ['version long', ['--version'], (c) => c.showVersion],
    ['version short', ['-v'], (c) => c.showVersion],
    ['help long', ['--help'], (c) => c.showHelp],
    ['help short', ['-h'], (c) => c.showHelp],
    [
      'multiple flags',
      ['-m', '/path', '-t', 'sse', '-p', '8080', '-l', 'debug', '-j'],
      (c) => c.manifestsPath === '/path' && c.transport === 'sse' && c.port === 8080 && c.logLevel === 'debug' && c.logJson,
    ],
    ['flag=value syntax', ['--port=8081', '-m=/eq'], (c) => c.port === 8081 && c.manifestsPath === '/eq'],
    ['parsing stops at the first non-flag', ['-p', '1', 'extra', '-p', '2'], (c) => c.port === 1],
  ])('Parse: %s', (_name, args, want) => {
    const { cfg, err } = parse(args);
    expect(err).toBeUndefined();
    expect(want(cfg!)).toBe(true);
  });

  it('Parse: invalid flag fails like flag.ContinueOnError', () => {
    const { err, stderr } = parse(['--invalid']);
    expect(err).toBeInstanceOf(FlagError);
    expect(err!.message).toBe('flag provided but not defined: -invalid');
    expect(stderr.startsWith('flag provided but not defined: -invalid\nUsage of mcp-meta:\n')).toBe(true);
  });

  it('Parse: flag value errors use Go wording', () => {
    expect(parse(['-p', 'abc']).err!.message).toBe('invalid value "abc" for flag -p: parse error');
    expect(parse(['-m']).err!.message).toBe('flag needs an argument: -m');
    expect(parse(['-j=maybe']).err!.message).toBe('invalid boolean value "maybe" for -j: parse error');
    expect(parse(['---x']).err!.message).toBe('bad flag syntax: ---x');
  });

  it('PrintDefaults lists flags sorted with defaults', () => {
    const d = flagDefaults();
    expect(d.startsWith('  -h\tShow help (shorthand)\n  -help\n    \tShow help\n  -host string\n    \tHost for SSE transport (default "127.0.0.1")\n')).toBe(true);
    expect(d).toContain('  -port int\n    \tPort for SSE transport (default 3000)\n');
  });

  it.each<[string, Partial<Config>, string | undefined]>([
    ['valid default config', { manifestsPath: './manifests', transport: 'stdio', port: 3000, logLevel: 'info' }, undefined],
    ['valid sse config', { manifestsPath: './manifests', transport: 'sse', port: 8080, logLevel: 'info' }, undefined],
    ['empty manifests path', { manifestsPath: '', transport: 'stdio', logLevel: 'info' }, 'manifests path is required'],
    ['invalid transport', { manifestsPath: './manifests', transport: 'invalid', logLevel: 'info' }, 'invalid transport'],
    ['port too low for sse', { manifestsPath: './manifests', transport: 'sse', port: 0, logLevel: 'info' }, 'invalid port'],
    ['port too high for sse', { manifestsPath: './manifests', transport: 'sse', port: 70000, logLevel: 'info' }, 'invalid port'],
    ['invalid port for stdio is ok', { manifestsPath: './manifests', transport: 'stdio', port: 0, logLevel: 'info' }, undefined],
    ['invalid log level', { manifestsPath: './manifests', transport: 'stdio', logLevel: 'invalid' }, 'invalid log level'],
    ['log level debug', { manifestsPath: './manifests', transport: 'stdio', logLevel: 'debug' }, undefined],
    ['log level warn', { manifestsPath: './manifests', transport: 'stdio', logLevel: 'warn' }, undefined],
    ['log level error', { manifestsPath: './manifests', transport: 'stdio', logLevel: 'error' }, undefined],
  ])('Validate: %s', (_name, overrides, errMsg) => {
    const run = () => validateConfig(cfgWith(overrides));
    if (errMsg === undefined) expect(run).not.toThrow();
    else expect(run).toThrow(errMsg);
  });

  it('Validate: exact messages', () => {
    expect(() => validateConfig(cfgWith({ manifestsPath: 'x', transport: 'tcp', logLevel: 'info' }))).toThrow('invalid transport: tcp (must be stdio, sse, or api)');
    expect(() => validateConfig(cfgWith({ manifestsPath: 'x', transport: 'api', port: 0, logLevel: 'info' }))).toThrow('invalid port: 0 (must be 1-65535)');
    expect(() => validateConfig(cfgWith({ manifestsPath: 'x', transport: 'stdio', logLevel: 'trace' }))).toThrow('invalid log level: trace (must be debug, info, warn, or error)');
  });

  it('Usage has every section', () => {
    const text = usage();
    for (const check of ['mcp-meta', 'USAGE:', 'OPTIONS:', '--manifests', '--transport', '--port', '--host', '--log-level', '--log-json', '--validate', '--version', '--help', 'EXAMPLES:', 'stdio', 'sse']) {
      expect(text).toContain(check);
    }
    expect(text.startsWith('mcp-meta - Daemonless MCP tool orchestrator\n\nUSAGE:\n')).toBe(true);
  });

  it('transport constants', () => {
    const transports: Transport[] = ['stdio', 'sse', 'api'];
    expect(transports).toEqual(['stdio', 'sse', 'api']);
  });
});
