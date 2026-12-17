import type { ServerResponse } from 'node:http';

/**
 * Go's encoding/json escapes `<`, `>`, `&`, U+2028 and U+2029 inside strings by default. These characters can only
 * appear inside JSON strings, so a global replace on the serialized text is exact.
 */
export function goEscape(json: string): string {
  return json.replace(/[<>&\u2028\u2029]/g, (c) => {
    switch (c) {
      case '<':
        return '\\u003c';
      case '>':
        return '\\u003e';
      case '&':
        return '\\u0026';
      case '\u2028':
        return '\\u2028';
      default:
        return '\\u2029';
    }
  });
}

/** JSON.stringify with Go's HTML escaping (json.Marshal). */
export function goMarshal(value: unknown): string {
  const text = JSON.stringify(value);
  return text === undefined ? 'null' : goEscape(text);
}

/** Recursively sorts object keys, which is how Go marshals map[string]any. */
export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Mirrors the Go server's writeJSON: Content-Type application/json, status, json.Encoder output (trailing newline). */
export function writeJson(res: ServerResponse, status: number, value: unknown): void {
  res.setHeader('Content-Type', 'application/json');
  res.statusCode = status;
  res.end(goMarshal(value) + '\n');
}

/** Mirrors writeError: {"error": message}. */
export function writeError(res: ServerResponse, status: number, message: string): void {
  writeJson(res, status, { error: message });
}

/** Mirrors Go's http.Error: text/plain body with a trailing newline. */
export function httpError(res: ServerResponse, message: string, status: number): void {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.statusCode = status;
  res.end(message + '\n');
}

/** Formats a duration in milliseconds the way Go's time.Duration.String() does. */
export function formatGoDuration(ms: number): string {
  const ns = Math.round(ms * 1e6);
  if (ns === 0) return '0s';
  const neg = ns < 0;
  let u = Math.abs(ns);
  let out: string;
  if (u < 1e9) {
    let unit: string;
    let div: number;
    if (u < 1e3) {
      return (neg ? '-' : '') + u + 'ns';
    } else if (u < 1e6) {
      unit = 'µs';
      div = 1e3;
    } else {
      unit = 'ms';
      div = 1e6;
    }
    out = trimFraction(u / div) + unit;
  } else {
    const h = Math.floor(u / 3.6e12);
    u -= h * 3.6e12;
    const m = Math.floor(u / 6e10);
    u -= m * 6e10;
    const s = trimFraction(u / 1e9);
    out = '';
    if (h > 0) out += h + 'h';
    if (h > 0 || m > 0) out += m + 'm';
    out += s + 's';
  }
  return (neg ? '-' : '') + out;
}

function trimFraction(n: number): string {
  return Number(n.toFixed(9)).toString();
}

const UNITS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  'µs': 1e-3,
  'μs': 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

/** Parses Go duration strings ("300ms", "1.5h", "2h45m"). Returns milliseconds. */
export function parseGoDuration(input: string): number {
  const fail = (): never => {
    throw new Error(`time: invalid duration "${input}"`);
  };
  let s = input;
  let neg = false;
  if (s.startsWith('-') || s.startsWith('+')) {
    neg = s[0] === '-';
    s = s.slice(1);
  }
  if (s === '0') return 0;
  if (s === '') fail();
  let total = 0;
  while (s !== '') {
    const num = /^(\d*)(\.\d*)?/.exec(s);
    if (!num || (num[1] === '' && (num[2] === undefined || num[2] === '.'))) fail();
    const value = Number((num![1] || '0') + (num![2] ?? ''));
    s = s.slice(num![0].length);
    const unitMatch = /^[^\d.]+/.exec(s);
    if (!unitMatch) throw new Error(`time: missing unit in duration "${input}"`);
    const unit = unitMatch[0];
    const factor = UNITS[unit];
    if (factor === undefined) throw new Error(`time: unknown unit "${unit}" in duration "${input}"`);
    total += value * factor;
    s = s.slice(unit.length);
  }
  return neg ? -total : total;
}

/** The JSON kind names Go uses in unmarshal errors. */
export function goJsonKind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'boolean') return 'bool';
  return typeof value;
}

/** Go's decoder matches struct fields case-insensitively; the last matching key wins. */
export function goField(obj: Record<string, unknown>, name: string): unknown {
  const lower = name.toLowerCase();
  let value: unknown;
  for (const key of Object.keys(obj)) {
    if (key === name || key.toLowerCase() === lower) value = obj[key];
  }
  return value;
}

/** A JSON syntax error with Go's encoding/json wording; eof marks input that ended inside a value. */
class GoJsonSyntaxError extends Error {
  constructor(
    message: string,
    readonly eof: boolean,
  ) {
    super(message);
  }
}

const GO_MAX_DEPTH = 10_000;

/** Go's quoteChar: the offending character as it appears in "invalid character ..." messages. */
function goQuoteChar(c: string): string {
  if (c === "'") return `'\\''`;
  if (c === '"') return `'"'`;
  const special: Record<string, string> = { '\x07': '\\a', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\v': '\\v', '\\': '\\\\' };
  if (special[c]) return `'${special[c]}'`;
  const code = c.codePointAt(0) ?? 0;
  if (code < 0x20 || code === 0x7f) return `'\\x${code.toString(16).padStart(2, '0')}'`;
  return `'${c}'`;
}

function syntax(c: string, context: string): GoJsonSyntaxError {
  return new GoJsonSyntaxError(`invalid character ${goQuoteChar(c)} ${context}`, false);
}

const EOF = (): GoJsonSyntaxError => new GoJsonSyntaxError('eof', true);

function skipWs(s: string, i: number): number {
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || s[i] === '\n')) i++;
  return i;
}

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';

function scanString(s: string, i: number): number {
  i++;
  for (;;) {
    if (i >= s.length) throw EOF();
    const c = s[i];
    if (c === '"') return i + 1;
    if (c === '\\') {
      i++;
      if (i >= s.length) throw EOF();
      if (s[i] === 'u') {
        for (let k = 0; k < 4; k++) {
          i++;
          if (i >= s.length) throw EOF();
          if (!/[0-9a-fA-F]/.test(s[i])) throw syntax(s[i], 'in \\u hexadecimal character escape');
        }
      } else if (!'"\\/bfnrt'.includes(s[i])) {
        throw syntax(s[i], 'in string escape code');
      }
      i++;
    } else if (c.charCodeAt(0) < 0x20) {
      throw syntax(c, 'in string literal');
    } else {
      i++;
    }
  }
}

function scanNumber(s: string, i: number): number {
  if (s[i] === '-') {
    i++;
    if (i >= s.length) throw EOF();
    if (!isDigit(s[i])) throw syntax(s[i], 'in numeric literal');
  }
  if (s[i] === '0') i++;
  else while (isDigit(s[i])) i++;
  if (s[i] === '.') {
    i++;
    if (i >= s.length) throw EOF();
    if (!isDigit(s[i])) throw syntax(s[i], 'after decimal point in numeric literal');
    while (isDigit(s[i])) i++;
  }
  if (s[i] === 'e' || s[i] === 'E') {
    i++;
    if (i >= s.length) throw EOF();
    if (s[i] === '+' || s[i] === '-') {
      i++;
      if (i >= s.length) throw EOF();
    }
    if (!isDigit(s[i])) throw syntax(s[i], 'in exponent of numeric literal');
    while (isDigit(s[i])) i++;
  }
  return i;
}

function scanLiteral(s: string, i: number, word: string): number {
  for (let k = 1; k < word.length; k++) {
    if (i + k >= s.length) throw EOF();
    if (s[i + k] !== word[k]) throw syntax(s[i + k], `in literal ${word} (expecting '${word[k]}')`);
  }
  return i + word.length;
}

/** Scans one JSON value starting at i (after whitespace) and returns the index just past it. */
function scanValue(s: string, i: number, depth: number): number {
  i = skipWs(s, i);
  if (i >= s.length) throw EOF();
  const c = s[i];
  if (c === '{' || c === '[') {
    if (depth + 1 > GO_MAX_DEPTH) throw new GoJsonSyntaxError('exceeded max depth', false);
    const close = c === '{' ? '}' : ']';
    i = skipWs(s, i + 1);
    if (i >= s.length) throw EOF();
    if (s[i] === close) return i + 1;
    for (;;) {
      if (c === '{') {
        if (s[i] !== '"') throw syntax(s[i], 'looking for beginning of object key string');
        i = skipWs(s, scanString(s, i));
        if (i >= s.length) throw EOF();
        if (s[i] !== ':') throw syntax(s[i], 'after object key');
        i++;
      }
      i = skipWs(s, scanValue(s, i, depth + 1));
      if (i >= s.length) throw EOF();
      if (s[i] === ',') {
        i = skipWs(s, i + 1);
        if (i >= s.length) throw EOF();
        continue;
      }
      if (s[i] === close) return i + 1;
      throw syntax(s[i], c === '{' ? 'after object key:value pair' : 'after array element');
    }
  }
  if (c === '"') return scanString(s, i);
  if (c === '-' || isDigit(c)) return scanNumber(s, i);
  if (c === 't') return scanLiteral(s, i, 'true');
  if (c === 'f') return scanLiteral(s, i, 'false');
  if (c === 'n') return scanLiteral(s, i, 'null');
  throw syntax(c, 'looking for beginning of value');
}

/** json.Unmarshal: the whole text must be one JSON value; errors use Go's wording. */
export function goUnmarshal(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Find Go's message for the first syntax error.
  }
  try {
    const end = scanValue(text, 0, 0);
    const rest = skipWs(text, end);
    if (rest < text.length) throw syntax(text[rest], 'after top-level value');
  } catch (err) {
    if (err instanceof GoJsonSyntaxError) throw new Error(err.eof ? 'unexpected end of JSON input' : err.message, { cause: err });
    throw err;
  }
  throw new Error('invalid JSON');
}

/**
 * Decodes the first JSON value of a body like json.NewDecoder(r.Body).Decode does: an empty body is "EOF", a truncated
 * one "unexpected EOF", and anything after the first value is ignored.
 */
export function decodeFirstJson(text: string): unknown {
  const start = skipWs(text, 0);
  if (start >= text.length) throw new Error('EOF');
  let end: number;
  try {
    end = scanValue(text, start, 0);
  } catch (err) {
    if (err instanceof GoJsonSyntaxError) throw new Error(err.eof ? 'unexpected EOF' : err.message, { cause: err });
    throw err;
  }
  return JSON.parse(text.slice(start, end));
}

/** Decodes a JSON value into a Go struct: null is a no-op, any non-object is a type error. */
export function goStruct(value: unknown, goType: string): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`json: cannot unmarshal ${goJsonKind(value)} into Go value of type ${goType}`);
  }
  return value as Record<string, unknown>;
}

/** A string field of a Go struct ("" when absent or null). */
export function goStringField(obj: Record<string, unknown>, field: string, structName: string): string {
  const v = goField(obj, field);
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new Error(`json: cannot unmarshal ${goJsonKind(v)} into Go struct field ${structName}.${field} of type string`);
  return v;
}

/** An int field of a Go struct (0 when absent or null). */
export function goIntField(obj: Record<string, unknown>, field: string, structName: string): number {
  const v = goField(obj, field);
  if (v === undefined || v === null) return 0;
  if (typeof v !== 'number') throw new Error(`json: cannot unmarshal ${goJsonKind(v)} into Go struct field ${structName}.${field} of type int`);
  if (!Number.isInteger(v)) throw new Error(`json: cannot unmarshal number ${v} into Go struct field ${structName}.${field} of type int`);
  return v;
}

/** How Go marshals a UTC time.Time: RFC3339 with nanosecond precision and trailing zeros trimmed. */
export function goTimeJSON(date: Date): string {
  return date.toISOString().replace(/\.(\d*?)0*Z$/, (_m, frac: string) => (frac ? `.${frac}Z` : 'Z'));
}
