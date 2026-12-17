/**
 * Small helpers that reproduce the Python semantics the original pod relied on (truthiness, dict.get,
 * float(), round(), sum() with compensated float addition, code-point string slicing, whitespace rules),
 * so the port gives the same answers as the Python implementation.
 */

export type Dict = Record<string, unknown>;

export function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !ArrayBuffer.isView(value);
}

/** Python type name of a JSON-like value, as used in Python error messages. */
export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'NoneType';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  if (typeof value === 'string') return 'str';
  if (Array.isArray(value)) return 'list';
  return 'dict';
}

/** Python truthiness: None, False, 0, '', [] and {} are falsy. */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return true;
}

/** `obj.get(key, fallback)` on a value that must be a dict (raises like Python otherwise). */
export function pyGet(obj: unknown, key: string, fallback: unknown): unknown {
  if (!isDict(obj)) throw new TypeError(`'${pyTypeName(obj)}' object has no attribute 'get'`);
  return Object.hasOwn(obj, key) ? obj[key] : fallback;
}

/** Raises Python's `unhashable type` error for values that cannot be dict keys. */
export function assertHashable(value: unknown): void {
  if (Array.isArray(value) || isDict(value)) throw new TypeError(`unhashable type: '${pyTypeName(value)}'`);
}

/** Iterates a value the way a Python `for` loop would (lists, string characters, dict keys). */
export function pyIter(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return Array.from(value);
  if (isDict(value)) return Object.keys(value);
  throw new TypeError(`'${pyTypeName(value)}' object is not iterable`);
}

/** Python whitespace as understood by `str.strip()` and `str.split()` without arguments. */
const PY_WS = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const PY_STRIP_RE = new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, 'g');
const PY_SPLIT_RE = new RegExp(`[${PY_WS}]+`);

export function pyStrip(text: string): string {
  return text.replace(PY_STRIP_RE, '');
}

export function pySplitWhitespace(text: string): string[] {
  return text.split(PY_SPLIT_RE).filter((part) => part.length > 0);
}

/** `len(text)` in code points. */
export function pyLen(text: string): number {
  let count = 0;
  for (const _char of text) count++;
  return count;
}

/** `text[:end]` in code points. */
export function pyStrSlice(text: string, end: number): string {
  if (end >= text.length) return text;
  return Array.from(text).slice(0, end).join('');
}

/** `items[:end]` where `end` comes from the caller: None means no limit, non-integers raise. */
export function pySliceEnd<T>(items: T[], end: unknown): T[] {
  if (end === null || end === undefined) return items.slice();
  if (typeof end === 'boolean') return items.slice(0, end ? 1 : 0);
  if (typeof end === 'number' && Number.isInteger(end)) return items.slice(0, end);
  throw new TypeError('slice indices must be integers or None or have an __index__ method');
}

/** `min(a, b)` with Python's comparison order (keeps the first argument unless the second is smaller). */
export function pyMin(a: number, b: number): number {
  return b < a ? b : a;
}

/** `max(a, b)` with Python's comparison order. */
export function pyMax(a: number, b: number): number {
  return b > a ? b : a;
}

/** `sum()` of floats: CPython 3.12+ adds floats with Neumaier compensated summation. */
export function pySum(values: Iterable<number>): number {
  let total = 0;
  let compensation = 0;
  let started = false;
  for (const value of values) {
    if (!started) {
      total = 0 + value;
      started = true;
      continue;
    }
    const next = total + value;
    if (Math.abs(total) >= Math.abs(value)) {
      compensation += total - next + value;
    } else {
      compensation += value - next + total;
    }
    total = next;
  }
  if (compensation && Number.isFinite(compensation)) total += compensation;
  return total;
}

/** `round(x, ndigits)`: correctly rounded, exact binary ties go to the even digit. */
export function pyRound(value: number, ndigits: number): number {
  return Number(pyFormatFixed(value, ndigits));
}

/** `f"{x:.Nf}"`: correctly rounded, exact binary ties go to the even digit. */
export function pyFormatFixed(value: number, ndigits: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  if (Math.abs(value) >= 1e21) return value.toFixed(ndigits);
  // toFixed(100) gives the exact decimal expansion, so an exact tie shows as a 5 followed only by zeros.
  const exact = value.toFixed(100);
  const [intPart, fraction] = exact.split('.');
  if (fraction[ndigits] === '5' && /^0*$/.test(fraction.slice(ndigits + 1))) {
    const lastDigit = Number(ndigits > 0 ? fraction[ndigits - 1] : intPart[intPart.length - 1]);
    if (lastDigit % 2 === 0) return ndigits > 0 ? `${intPart}.${fraction.slice(0, ndigits)}` : intPart;
  }
  return value.toFixed(ndigits);
}

/** `repr(float)`. */
export function pyFloatRepr(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const [mantissa, exponentText] = value.toExponential().split('e');
  const exponent = Number(exponentText);
  const negative = mantissa.startsWith('-');
  const digits = mantissa.replace('-', '').replace('.', '');
  let out: string;
  if (exponent >= -4 && exponent < 16) {
    if (exponent >= 0) {
      const intPart = digits.slice(0, exponent + 1).padEnd(exponent + 1, '0');
      const fraction = digits.slice(exponent + 1);
      out = `${intPart}.${fraction || '0'}`;
    } else {
      out = `0.${'0'.repeat(-exponent - 1)}${digits}`;
    }
  } else {
    const head = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    out = `${head}e${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`;
  }
  return negative ? `-${out}` : out;
}

function pyStringRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\\') out += '\\\\';
    else if (char === quote) out += `\\${quote}`;
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += char;
  }
  return `${quote}${out}${quote}`;
}

/** `repr(value)` for JSON-like values. */
export function pyRepr(value: unknown): string {
  if (typeof value === 'string') return pyStringRepr(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`;
  if (isDict(value)) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item)}`)
      .join(', ')}}`;
  }
  return pyStr(value);
}

/** `str(value)` (and f-string interpolation) for JSON-like values. */
export function pyStr(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Math.abs(value) < 1e21) return BigInt(value).toString();
    return pyFloatRepr(value);
  }
  return pyRepr(value);
}

const PY_FLOAT_RE =
  /^[+-]?(?:(?:\d(?:_?\d)*)?\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|\d(?:_?\d)*\.?(?:[eE][+-]?\d(?:_?\d)*)?|inf(?:inity)?|nan)$/i;

/** `float(text)` with Python's accepted syntax. */
export function pyParseFloat(text: string): number {
  const stripped = pyStrip(text);
  if (!PY_FLOAT_RE.test(stripped)) throw new Error(`could not convert string to float: ${pyRepr(text)}`);
  const lower = stripped.toLowerCase();
  if (lower.includes('inf')) return lower.startsWith('-') ? -Infinity : Infinity;
  if (lower.includes('nan')) return Number.NaN;
  return Number(stripped.replace(/_/g, ''));
}

/** `float(value)`. */
export function pyFloat(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') return pyParseFloat(value);
  throw new TypeError(`float() argument must be a string or a real number, not '${pyTypeName(value)}'`);
}

/** `json.loads(value)` for a database column: anything but text raises like Python. */
export function pyJsonLoads(value: unknown): unknown {
  if (typeof value !== 'string') {
    throw new TypeError(`the JSON object must be str, bytes or bytearray, not ${pyTypeName(value)}`);
  }
  return JSON.parse(value);
}

/** `time.time()`. */
export function pyTime(): number {
  return Date.now() / 1000;
}

/** `random.gauss(mu, sigma)` (Box-Muller). */
export function pyGauss(mu: number, sigma: number): number {
  let u = 0;
  while (u === 0) u = Math.random();
  const v = Math.random();
  return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** `random.shuffle(items)` in place. */
export function pyShuffle<T>(items: T[]): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}

/** Python's ValueError (some pods map it to a dedicated JSON-RPC error code). */
export class PyValueError extends Error {
  override name = 'ValueError';
}

/** `item in container`. */
export function pyContains(container: unknown, item: unknown): boolean {
  if (isDict(container)) {
    assertHashable(item);
    return typeof item === 'string' && Object.hasOwn(container, item);
  }
  if (Array.isArray(container)) return container.some((element) => element === item);
  if (typeof container === 'string') {
    if (typeof item !== 'string') throw new TypeError(`'in <string>' requires string as left operand, not ${pyTypeName(item)}`);
    return container.includes(item);
  }
  throw new TypeError(`argument of type '${pyTypeName(container)}' is not iterable`);
}

/** `sequence[:end]` for the sequence types JSON can produce. */
export function pySliceSeq(sequence: unknown, end: unknown): unknown {
  if (Array.isArray(sequence)) return pySliceEnd(sequence, end);
  if (typeof sequence === 'string') return pySliceEnd(Array.from(sequence), end).join('');
  // Python 3.12+ slices are hashable, so slicing a dict is a key lookup: KeyError(slice(None, end, None)).
  if (isDict(sequence)) throw new Error(`slice(None, ${pyRepr(end ?? null)}, None)`);
  throw new TypeError(`'${pyTypeName(sequence)}' object is not subscriptable`);
}

/** `len(value)` for the sized types JSON can produce. */
export function pyLenOf(value: unknown): number {
  if (typeof value === 'string') return pyLen(value);
  if (Array.isArray(value)) return value.length;
  if (isDict(value)) return Object.keys(value).length;
  throw new TypeError(`object of type '${pyTypeName(value)}' has no len()`);
}

/** `urllib.parse.quote_plus(text)`. */
export function pyQuotePlus(text: string): string {
  let out = '';
  for (const byte of new TextEncoder().encode(text)) {
    const char = String.fromCharCode(byte);
    if (/[A-Za-z0-9_.\-~]/.test(char)) out += char;
    else if (byte === 0x20) out += '+';
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** `urllib.parse.urlencode(pairs)` (values formatted with `str()`). */
export function pyUrlencode(pairs: Array<[string, unknown]>): string {
  return pairs.map(([key, value]) => `${pyQuotePlus(key)}=${pyQuotePlus(pyStr(value))}`).join('&');
}
