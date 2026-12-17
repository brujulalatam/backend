import { createHash } from 'node:crypto';

/** Go's `%v` for a `[]string`: `[a b c]`. */
export function goSlice(values: readonly unknown[]): string {
  return `[${values.map((value) => String(value)).join(' ')}]`;
}

/** Go's `%.1f`. */
export function fixed1(value: number): string {
  return value.toFixed(1);
}

/**
 * Go's `json.MarshalIndent(v, "", "  ")`: two-space indentation and Go's HTML-safe escaping
 * of `<`, `>`, `&`, U+2028 and U+2029.
 */
export function goJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Hex SHA-256 over the concatenated parts (`sha256.New()` + `h.Write(...)` + `%x`). */
export function sha256Hex(...parts: Array<string | Uint8Array>): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part);
  }
  return hash.digest('hex');
}

/** Go's `strconv.Atoi`: optional sign and decimal digits only; throws on anything else. */
export function atoi(value: string): number {
  if (!/^[+-]?\d+$/.test(value)) {
    throw new Error(`strconv.Atoi: parsing ${JSON.stringify(value)}: invalid syntax`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`strconv.Atoi: parsing ${JSON.stringify(value)}: value out of range`);
  }
  return parsed;
}

/** Go's `fmt.Sscanf(s, "%d", &n)`: leading integer or 0. */
export function scanInt(value: string): number {
  const match = /^\s*([+-]?\d+)/.exec(value);
  return match ? Number(match[1]) : 0;
}

/** Go's `time.Time.Format("2006-01-02 15:04:05")` in local time. */
export function formatDateTime(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** Go's `time.Time.Format(time.RFC3339)` in local time with the numeric zone offset. */
export function formatRfc3339(date: Date): string {
  const pad = (n: number): string => String(Math.abs(n)).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const zone = offset === 0 ? 'Z' : `${offset > 0 ? '+' : '-'}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${zone}`
  );
}

/** The Go zero `time.Time` formatted as RFC 3339. */
export const ZERO_TIME_RFC3339 = '0001-01-01T00:00:00Z';
