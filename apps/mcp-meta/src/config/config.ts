/** Command-line configuration with Go's flag package semantics (Go: internal/config). */
export type Transport = 'stdio' | 'sse' | 'api';

export interface Config {
  manifestsPath: string;
  transport: string;
  port: number;
  host: string;
  logLevel: string;
  logJson: boolean;
  validateOnly: boolean;
  showVersion: boolean;
  showHelp: boolean;
}

export function newConfig(): Config {
  return {
    manifestsPath: './manifests',
    transport: 'stdio',
    port: 3000,
    host: '127.0.0.1',
    logLevel: 'info',
    logJson: false,
    validateOnly: false,
    showVersion: false,
    showHelp: false,
  };
}

type Key = keyof Config;

interface FlagDef {
  key: Key;
  kind: 'string' | 'int' | 'bool';
  usage: string;
}

const FLAGS: Record<string, FlagDef> = {
  manifests: { key: 'manifestsPath', kind: 'string', usage: 'Directory containing tool manifests' },
  m: { key: 'manifestsPath', kind: 'string', usage: 'Directory containing tool manifests (shorthand)' },
  transport: { key: 'transport', kind: 'string', usage: 'Transport type: stdio, sse' },
  t: { key: 'transport', kind: 'string', usage: 'Transport type (shorthand)' },
  port: { key: 'port', kind: 'int', usage: 'Port for SSE transport' },
  p: { key: 'port', kind: 'int', usage: 'Port for SSE transport (shorthand)' },
  host: { key: 'host', kind: 'string', usage: 'Host for SSE transport' },
  'log-level': { key: 'logLevel', kind: 'string', usage: 'Log level: debug, info, warn, error' },
  l: { key: 'logLevel', kind: 'string', usage: 'Log level (shorthand)' },
  'log-json': { key: 'logJson', kind: 'bool', usage: 'Output logs as JSON' },
  j: { key: 'logJson', kind: 'bool', usage: 'Output logs as JSON (shorthand)' },
  validate: { key: 'validateOnly', kind: 'bool', usage: 'Validate manifests and exit' },
  version: { key: 'showVersion', kind: 'bool', usage: 'Show version' },
  v: { key: 'showVersion', kind: 'bool', usage: 'Show version (shorthand)' },
  help: { key: 'showHelp', kind: 'bool', usage: 'Show help' },
  h: { key: 'showHelp', kind: 'bool', usage: 'Show help (shorthand)' },
};

/** Go's flag.PrintDefaults output for this flag set. */
export function flagDefaults(): string {
  const defaults = newConfig();
  let out = '';
  for (const name of Object.keys(FLAGS).sort()) {
    const def = FLAGS[name];
    let line = `  -${name}`;
    if (def.kind !== 'bool') line += def.kind === 'int' ? ' int' : ' string';
    line += line.length <= 4 ? '\t' : '\n    \t';
    line += def.usage;
    const value = defaults[def.key];
    if (def.kind === 'string' && value !== '') line += ` (default ${JSON.stringify(value)})`;
    if (def.kind === 'int' && value !== 0) line += ` (default ${String(value)})`;
    out += line + '\n';
  }
  return out;
}

function parseGoInt(s: string): number | undefined {
  if (!/^[+-]?(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|0[0-7_]*|[1-9][0-9_]*)$/.test(s)) return undefined;
  const neg = s.startsWith('-');
  let body = s.replace(/^[+-]/, '').replace(/_/g, '');
  if (/^0[0-7]+$/.test(body)) body = '0o' + body.slice(1);
  const n = Number(body);
  return neg ? -n : n;
}

function parseGoBool(s: string): boolean | undefined {
  if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(s)) return true;
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(s)) return false;
  return undefined;
}

/** A parse failure; Go's FlagSet also printed the message and the defaults to stderr. */
export class FlagError extends Error {}

/**
 * Parses arguments like flag.FlagSet with ContinueOnError: `-x v`, `--x v`, `-x=v`; parsing stops at the first non-flag
 * argument or `--`.
 */
export function parseConfig(args: string[], stderr: NodeJS.WritableStream = process.stderr): Config {
  const cfg = newConfig();
  const fail = (msg: string): never => {
    stderr.write(`${msg}\nUsage of mcp-meta:\n${flagDefaults()}`);
    throw new FlagError(msg);
  };
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg.length < 2 || arg[0] !== '-') break;
    let numMinuses = 1;
    if (arg[1] === '-') {
      numMinuses = 2;
      // "--" ends the flags; the remaining arguments are ignored, as in Go.
      if (arg.length === 2) break;
    }
    let name = arg.slice(numMinuses);
    if (name.length === 0 || name[0] === '-' || name[0] === '=') fail(`bad flag syntax: ${arg}`);
    i++;
    let value: string | undefined;
    const eq = name.indexOf('=');
    if (eq > 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    const def = FLAGS[name];
    if (!def) fail(`flag provided but not defined: -${name}`);
    if (def.kind === 'bool') {
      if (value === undefined) {
        (cfg[def.key] as boolean) = true;
      } else {
        const b = parseGoBool(value);
        if (b === undefined) fail(`invalid boolean value ${JSON.stringify(value)} for -${name}: parse error`);
        (cfg[def.key] as boolean) = b!;
      }
      continue;
    }
    if (value === undefined) {
      if (i >= args.length) fail(`flag needs an argument: -${name}`);
      value = args[i++];
    }
    if (def.kind === 'int') {
      const n = parseGoInt(value);
      if (n === undefined) fail(`invalid value ${JSON.stringify(value)} for flag -${name}: parse error`);
      if (!Number.isSafeInteger(n) || Math.abs(n!) > 2 ** 63) fail(`invalid value ${JSON.stringify(value)} for flag -${name}: value out of range`);
      (cfg[def.key] as number) = n!;
    } else {
      (cfg[def.key] as string) = value;
    }
  }
  return cfg;
}

export function validateConfig(c: Config): void {
  if (c.manifestsPath === '') throw new Error('manifests path is required');
  if (!['stdio', 'sse', 'api'].includes(c.transport)) throw new Error(`invalid transport: ${c.transport} (must be stdio, sse, or api)`);
  if ((c.transport === 'sse' || c.transport === 'api') && (c.port < 1 || c.port > 65535)) {
    throw new Error(`invalid port: ${c.port} (must be 1-65535)`);
  }
  if (!['debug', 'info', 'warn', 'error'].includes(c.logLevel)) {
    throw new Error(`invalid log level: ${c.logLevel} (must be debug, info, warn, or error)`);
  }
}

export function usage(): string {
  return `mcp-meta - Daemonless MCP tool orchestrator

USAGE:
    mcp-meta [OPTIONS]

OPTIONS:
    -m, --manifests <DIR>      Directory containing tool manifests (default: ./manifests)
    -t, --transport <TYPE>     Transport type: stdio, sse, api (default: stdio)
    -p, --port <PORT>          Port for SSE/API transport (default: 3000)
    --host <HOST>              Host for SSE/API transport (default: 127.0.0.1)
    -l, --log-level <LEVEL>    Log level: debug, info, warn, error (default: info)
    -j, --log-json             Output logs as JSON
    --validate                 Validate manifests and exit
    -v, --version              Print version
    -h, --help                 Print help

EXAMPLES:
    # stdio mode (for Claude Desktop)
    mcp-meta --manifests /path/to/manifests

    # SSE mode (for web MCP clients)
    mcp-meta --manifests /path/to/manifests --transport sse --port 8080

    # API mode (REST API + MCP over HTTP)
    mcp-meta --manifests /path/to/manifests --transport api --port 8080

    # Debug mode with JSON logs
    mcp-meta --manifests /path/to/manifests --log-level debug --log-json

    # Validate manifests only
    mcp-meta --manifests /path/to/manifests --validate
`;
}
