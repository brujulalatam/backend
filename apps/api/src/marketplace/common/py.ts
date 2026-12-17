/**
 * Small helpers that reproduce Python behaviour the original service exposed
 * on the wire: lenient base64 decoding, float formatting, `repr`, `str.split`
 * and `json.dumps`. Keeping them in one place makes the intent explicit at
 * every call site instead of hiding the quirks in ad-hoc code.
 */

/** Thrown when input would make Python's `base64.b64decode` raise. */
export class Base64DecodeError extends Error {}

/**
 * `base64.b64decode(s)` with `validate=False`: characters outside the base64
 * alphabet are discarded, and the call fails only on impossible lengths or
 * missing padding.
 */
export function pyB64decode(input: string): Buffer {
  let data = '';
  let pads = 0;
  for (const ch of input) {
    if (/[A-Za-z0-9+/]/.test(ch)) {
      if (pads > 0) break; // data after padding ends the quantum in binascii
      data += ch;
    } else if (ch === '=') {
      pads += 1;
    }
  }
  const rem = data.length % 4;
  if (rem === 1) {
    throw new Base64DecodeError(
      `Invalid base64-encoded string: number of data characters (${data.length}) cannot be 1 more than a multiple of 4`,
    );
  }
  if ((rem === 2 && pads < 2) || (rem === 3 && pads < 1)) throw new Base64DecodeError('Incorrect padding');
  return Buffer.from(data, 'base64');
}

/** `base64.b64decode(s, validate=True)`: strict alphabet and padding. */
export function pyB64decodeStrict(input: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input)) {
    throw new Base64DecodeError('Non-base64 digit found');
  }
  return Buffer.from(input, 'base64');
}

/** `bytes.fromhex(s)`: pairs of hex digits, whitespace between pairs allowed. */
export function pyFromHex(input: string): Buffer | null {
  const compact = input.replace(/\s+/g, '');
  if (compact.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(compact)) return null;
  return Buffer.from(compact, 'hex');
}

/** `str(float)` / `repr(float)`: shortest round-trip form, always with a decimal point. */
export function pyFloatStr(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  const abs = Math.abs(value);
  if (abs !== 0 && (abs < 1e-4 || abs >= 1e16)) {
    const [mantissa, exponent] = value.toExponential().split('e') as [string, string];
    const exp = Number(exponent);
    const sign = exp < 0 ? '-' : '+';
    return `${mantissa}e${sign}${String(Math.abs(exp)).padStart(2, '0')}`;
  }
  const text = String(value);
  return Number.isInteger(value) ? `${text}.0` : text;
}

/** `round(x, ndigits)` for the small, positive money values this service handles. */
export function pyRound(value: number, ndigits: number): number {
  const factor = 10 ** ndigits;
  const scaled = value * factor;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  // Banker's rounding on an exact half, like Python's round().
  let rounded: number;
  if (Math.abs(diff - 0.5) < 1e-9) rounded = floor % 2 === 0 ? floor : floor + 1;
  else rounded = Math.round(scaled);
  return Number((rounded / factor).toFixed(ndigits));
}

/** `repr(str)`: single quotes unless the text contains one and no double quote. */
export function pyStrRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\\') out += '\\\\';
    else if (ch === quote) out += `\\${quote}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return out + quote;
}

/** `repr(list[str])`, e.g. `['a', 'b']`. */
export function pyListRepr(values: unknown[]): string {
  return `[${values.map((v) => (typeof v === 'string' ? pyStrRepr(v) : String(v))).join(', ')}]`;
}

/** Characters Python's `str.split()` treats as whitespace (U+001C..U+001F included). */
// eslint-disable-next-line no-control-regex
const PY_WHITESPACE = /[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u;

/** `s.split()` with no arguments. */
export function pySplit(value: string): string[] {
  return value.split(PY_WHITESPACE).filter((part) => part.length > 0);
}

/** `s.strip()` with no arguments. */
export function pyStrip(value: string): string {
  return value.replace(
    // eslint-disable-next-line no-control-regex
    /^[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu,
    '',
  );
}

/** Compare two strings by Unicode code point, the order Python's `sorted()` uses. */
export function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i]!.codePointAt(0) ?? 0) - (right[i]!.codePointAt(0) ?? 0);
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

function escapeAscii(text: string): string {
  let out = '';
  for (const unit of text) {
    const code = unit.codePointAt(0) ?? 0;
    if (code < 0x7f) {
      out += unit;
      continue;
    }
    if (code > 0xffff) {
      const offset = code - 0x10000;
      const high = 0xd800 + (offset >> 10);
      const low = 0xdc00 + (offset & 0x3ff);
      out += `\\u${high.toString(16).padStart(4, '0')}\\u${low.toString(16).padStart(4, '0')}`;
    } else {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    }
  }
  return out;
}

interface DumpsOptions {
  sortKeys?: boolean;
  compact?: boolean;
  ensureAscii?: boolean;
}

/**
 * `json.dumps(value)`: by default `", "` / `": "` separators and ASCII-only
 * output; `compact` gives `(",", ":")`, `sortKeys` sorts object keys by code
 * point.
 */
export function pyJsonDumps(value: unknown, options: DumpsOptions = {}): string {
  const { sortKeys = false, compact = false, ensureAscii = true } = options;
  const itemSep = compact ? ',' : ', ';
  const keySep = compact ? ':' : ': ';
  const encodeString = (text: string): string => {
    const json = JSON.stringify(text);
    return ensureAscii ? escapeAscii(json) : json;
  };
  const encode = (node: unknown): string => {
    if (node === null || node === undefined) return 'null';
    if (typeof node === 'string') return encodeString(node);
    if (typeof node === 'boolean') return node ? 'true' : 'false';
    if (typeof node === 'number') {
      if (Number.isNaN(node)) return 'NaN';
      if (!Number.isFinite(node)) return node > 0 ? 'Infinity' : '-Infinity';
      return String(node);
    }
    if (typeof node === 'bigint') return node.toString();
    if (node instanceof PyFloat) {
      const v = node.value;
      if (Number.isNaN(v)) return 'NaN';
      if (!Number.isFinite(v)) return v > 0 ? 'Infinity' : '-Infinity';
      return pyFloatStr(v);
    }
    if (Array.isArray(node)) return `[${node.map(encode).join(itemSep)}]`;
    if (typeof node === 'object') {
      let keys = Object.keys(node as Record<string, unknown>).filter(
        (key) => (node as Record<string, unknown>)[key] !== undefined,
      );
      if (sortKeys) keys = keys.sort(compareCodePoints);
      return `{${keys
        .map((key) => `${encodeString(key)}${keySep}${encode((node as Record<string, unknown>)[key])}`)
        .join(itemSep)}}`;
    }
    return encodeString(String(node));
  };
  return encode(value);
}

/** `f"{value:.7f}"`. */
export function fixed7(value: number): string {
  return value.toFixed(7);
}

/** Current Unix time as a float, like `time.time()`. */
export function nowSeconds(): number {
  return Date.now() / 1000;
}

/** `uuid.uuid4().hex`. */
export function uuidHex(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, '');
}

/** `time.strftime("%H:%M:%S")` in local time. */
export function hhmmss(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** `f"{type(e).__name__}: {e}"` for a caught JS value. */
export function errorWithType(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return `Error: ${String(error)}`;
}

/**
 * Python's `RuntimeError`. Some routes answer differently for it than for any
 * other failure (500 "build failed" versus 503 "could not build"), so the
 * distinction is kept.
 */
export class RuntimeError extends Error {
  override name = 'RuntimeError';
}

/** Python's `ValueError`. */
export class ValueError extends Error {
  override name = 'ValueError';
}

/** `str(e)` for a caught JS value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A JSON number Python's `json.loads` would have kept a `float` (its literal
 * had a `.`, `e` or `E`), so it prints as `1.0` and not `1`. Produced by
 * `pyJsonLoads`; `pyRepr`, `pyTruthy` and `pyJsonDumps` understand it.
 */
export class PyFloat {
  constructor(readonly value: number) {}

  toJSON(): number {
    return this.value;
  }
}

/**
 * `json.loads(text)` for values that are printed back with Python's `str()`:
 * floats stay `PyFloat` and integers beyond 2^53 stay exact as `bigint`, which
 * `JSON.parse` alone would flatten into one lossy number type.
 */
export function pyJsonLoads(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }): unknown => {
    if (typeof value !== 'number' || context?.source === undefined) return value;
    if (/[.eE]/.test(context.source)) return new PyFloat(value);
    if (!Number.isSafeInteger(value)) return BigInt(context.source);
    return value;
  };
  return JSON.parse(text, reviver as Parameters<typeof JSON.parse>[1]);
}

/** `type(value).__name__` for JSON-shaped values. */
export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'NoneType';
  if (value instanceof PyFloat) return 'float';
  if (typeof value === 'string') return 'str';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'bigint') return 'int';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  if (Array.isArray(value)) return 'list';
  return 'dict';
}

/**
 * `repr(value)` for JSON-shaped data (dict, list, str, number, bool, None),
 * e.g. `{'error': 'boom', 'code': 3}`. Integers print without a decimal point,
 * since JSON numbers lose Python's int/float distinction.
 */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'string') return pyStrRepr(value);
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (value instanceof PyFloat) return pyFloatStr(value.value);
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : pyFloatStr(value);
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    return `{${entries.map(([k, v]) => `${pyStrRepr(k)}: ${pyRepr(v)}`).join(', ')}}`;
  }
  return String(value);
}

/** `str(value)`: strings as they are, everything else as `repr`. */
export function pyStr(value: unknown): string {
  return typeof value === 'string' ? value : pyRepr(value);
}

/** `s.title()`: upper-case the first cased letter of every run of letters, lower-case the rest. */
export function pyTitle(value: string): string {
  let out = '';
  let previousCased = false;
  for (const ch of value) {
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    const cased = lower !== upper;
    out += cased ? (previousCased ? lower : upper) : ch;
    previousCased = cased;
  }
  return out;
}

/** `text[:n]` counted in code points, as Python slices strings. */
export function pyHead(text: string, n: number): string {
  if (text.length <= n) return text;
  return Array.from(text).slice(0, n).join('');
}

/** Python truthiness for JSON-shaped values: empty containers, "", 0, null and false are falsy. */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false;
  if (typeof value === 'number' && Number.isNaN(value)) return true;
  if (value instanceof PyFloat) return value.value !== 0;
  if (typeof value === 'bigint') return value !== 0n;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}
