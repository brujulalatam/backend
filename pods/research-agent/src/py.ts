/**
 * Small helpers that reproduce the Python semantics the original pod relied on
 * (dict.get, truthiness, str(), str.strip(), len(), slicing, str.join), so the
 * port answers the same inputs with the same outputs, including the error
 * messages Python raised for unexpected value types.
 */

export type Dict = Record<string, unknown>;

/** Python's whitespace set, as used by str.strip() and str.split(). */
const PY_WHITESPACE = new Set(
  [
    '\t', '\n', '\x0b', '\x0c', '\r', '\x1c', '\x1d', '\x1e', '\x1f', ' ', '\x85', '\xa0', '\u1680',
    '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006', '\u2007', '\u2008', '\u2009',
    '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000',
  ],
);

/** A JSON object (Python dict). */
export function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Python bool is a subclass of int. */
export function isPyInt(value: unknown): value is number | boolean {
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isInteger(value));
}

/** The Python type name of a JSON value, for error messages. */
export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'NoneType';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  if (typeof value === 'string') return 'str';
  if (Array.isArray(value)) return 'list';
  return 'dict';
}

/** An exception whose message is what str(exc) printed in Python. */
export class PyError extends Error {}

/** `obj.get(key, default)`: the stored value (even null) when the key exists. */
export function pyGet(obj: unknown, key: string, fallback: unknown = null): unknown {
  if (!isDict(obj)) {
    throw new PyError(`'${pyTypeName(obj)}' object has no attribute 'get'`);
  }
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : fallback;
}

/** Python truthiness of a JSON value. */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return Object.keys(value as object).length > 0;
}

/** `a or b` on JSON values. */
export function pyOr(value: unknown, fallback: unknown): unknown {
  return pyTruthy(value) ? value : fallback;
}

function reprFloat(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  const [mantissa, exponentText] = value.toExponential().split('e');
  const exponent = Number(exponentText);
  if (exponent < -4 || exponent >= 16) {
    const sign = exponent < 0 ? '-' : '+';
    return `${mantissa}e${sign}${String(Math.abs(exponent)).padStart(2, '0')}`;
  }
  return String(value);
}

function reprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of value) {
    if (ch === '\\') out += '\\\\';
    else if (ch === quote) out += `\\${quote}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f) {
      out += `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
    } else out += ch;
  }
  return out + quote;
}

/** repr() of a JSON value. */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : reprFloat(value);
  if (typeof value === 'string') return reprString(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`;
  const entries = Object.entries(value as Dict).map(([k, v]) => `${reprString(k)}: ${pyRepr(v)}`);
  return `{${entries.join(', ')}}`;
}

/** str() of a JSON value, as an f-string interpolates it. */
export function pyStr(value: unknown): string {
  return typeof value === 'string' ? value : pyRepr(value);
}

/** str.strip(chars?) — Python's whitespace set by default. */
export function pyStrip(value: string, chars?: string): string {
  const strip = chars === undefined ? (ch: string) => PY_WHITESPACE.has(ch) : (ch: string) => chars.includes(ch);
  let start = 0;
  let end = value.length;
  while (start < end && strip(value[start] as string)) start += 1;
  while (end > start && strip(value[end - 1] as string)) end -= 1;
  return value.slice(start, end);
}

/** `value.strip()` where Python raised AttributeError for a non-string. */
export function pyStripValue(value: unknown): string {
  if (typeof value !== 'string') {
    throw new PyError(`'${pyTypeName(value)}' object has no attribute 'strip'`);
  }
  return pyStrip(value);
}

/** str.split() with no separator: runs of whitespace, no empty items. */
export function pySplitWhitespace(value: string): string[] {
  const words: string[] = [];
  let current = '';
  for (const ch of value) {
    if (PY_WHITESPACE.has(ch)) {
      if (current) words.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) words.push(current);
  return words;
}

/** Iterating a value: list items, string characters or dict keys. */
export function pyIter(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.slice();
  if (typeof value === 'string') return Array.from(value);
  if (isDict(value)) return Object.keys(value);
  throw new PyError(`'${pyTypeName(value)}' object is not iterable`);
}

/** len() of a value (strings count code points, as Python does). */
export function pyLen(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'string') return Array.from(value).length;
  if (isDict(value)) return Object.keys(value).length;
  throw new PyError(`object of type '${pyTypeName(value)}' has no len()`);
}

/** `value[:end]` on a string, by code points. */
export function pyStringSlice(value: string, end: number): string {
  return Array.from(value).slice(0, end).join('');
}

/** `value[:end]` on a list or a string. */
export function pySlice(value: unknown, end: number): unknown {
  if (Array.isArray(value)) return value.slice(0, end);
  if (typeof value === 'string') return pyStringSlice(value, end);
  if (isDict(value)) throw new PyError("unhashable type: 'slice'");
  throw new PyError(`'${pyTypeName(value)}' object is not subscriptable`);
}

/** `sep.join(value)`: every item must already be a string. */
export function pyJoin(separator: string, value: unknown): string {
  if (!Array.isArray(value) && typeof value !== 'string' && !isDict(value)) {
    throw new PyError('can only join an iterable');
  }
  const items = pyIter(value);
  items.forEach((item, index) => {
    if (typeof item !== 'string') {
      throw new PyError(`sequence item ${index}: expected str instance, ${pyTypeName(item)} found`);
    }
  });
  return items.join(separator);
}

/** str(exc) for anything thrown. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
