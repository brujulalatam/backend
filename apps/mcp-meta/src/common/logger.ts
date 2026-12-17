/** A slog-like structured logger writing to stderr (stdout is reserved for the stdio transport). */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: -4, info: 0, warn: 4, error: 8 };

export type LogAttrs = Record<string, unknown>;

export interface LoggerOptions {
  level?: LogLevel;
  json?: boolean;
  write?: (line: string) => void;
}

export class Logger {
  private readonly minLevel: number;
  private readonly json: boolean;
  private readonly write: (line: string) => void;

  constructor(
    options: LoggerOptions = {},
    private readonly base: LogAttrs = {},
  ) {
    this.minLevel = LEVELS[options.level ?? 'info'];
    this.json = options.json ?? false;
    this.write = options.write ?? ((line) => process.stderr.write(line));
    this.options = options;
  }

  private readonly options: LoggerOptions;

  with(attrs: LogAttrs): Logger {
    return new Logger(this.options, { ...this.base, ...attrs });
  }

  enabled(level: LogLevel): boolean {
    return LEVELS[level] >= this.minLevel;
  }

  debug(msg: string, attrs?: LogAttrs): void {
    this.log('debug', msg, attrs);
  }

  info(msg: string, attrs?: LogAttrs): void {
    this.log('info', msg, attrs);
  }

  warn(msg: string, attrs?: LogAttrs): void {
    this.log('warn', msg, attrs);
  }

  error(msg: string, attrs?: LogAttrs): void {
    this.log('error', msg, attrs);
  }

  log(level: LogLevel, msg: string, attrs?: LogAttrs): void {
    if (!this.enabled(level)) return;
    const all = { ...this.base, ...attrs };
    const time = new Date().toISOString();
    if (this.json) {
      const rec: Record<string, unknown> = { time, level: level.toUpperCase(), msg };
      for (const [k, v] of Object.entries(all)) rec[k] = normalize(v);
      this.write(JSON.stringify(rec) + '\n');
      return;
    }
    let line = `time=${time} level=${level.toUpperCase()} msg=${quote(msg)}`;
    for (const [k, v] of Object.entries(all)) line += ` ${k}=${quote(textValue(v))}`;
    this.write(line + '\n');
  }
}

/** A logger that discards everything (tests, nil loggers in Go). */
export function discardLogger(): Logger {
  return new Logger({ level: 'error', write: () => undefined });
}

function normalize(v: unknown): unknown {
  if (v instanceof Error) return v.message;
  return v;
}

function textValue(v: unknown): string {
  if (v instanceof Error) return v.message;
  if (typeof v === 'string') return v;
  if (v === undefined) return '<nil>';
  if (typeof v === 'object' && v !== null) return JSON.stringify(v);
  return String(v);
}

/** slog's needsQuoting: empty, spaces, '=', '"', control or non-printable characters (printable Unicode such as µ stays bare). */
function quote(s: string): string {
  return s === '' || /[\s"=]/u.test(s) || /[\p{C}]/u.test(s) ? JSON.stringify(s) : s;
}
