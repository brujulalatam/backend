/** Go `time.Duration` helpers. Durations are expressed in nanoseconds (as `number`). */

export const NANOSECOND = 1;
export const MICROSECOND = 1000 * NANOSECOND;
export const MILLISECOND = 1000 * MICROSECOND;
export const SECOND = 1000 * MILLISECOND;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

const UNITS: Record<string, number> = {
  ns: NANOSECOND,
  us: MICROSECOND,
  µs: MICROSECOND, // U+00B5 micro sign
  μs: MICROSECOND, // U+03BC Greek mu
  ms: MILLISECOND,
  s: SECOND,
  m: MINUTE,
  h: HOUR,
};

/**
 * Port of Go's `time.ParseDuration`: a possibly signed sequence of decimal numbers, each with an
 * optional fraction and a unit suffix (`300ms`, `-1.5h`, `2h45m`). Returns nanoseconds.
 */
export function parseDuration(input: string): number {
  const original = input;
  let s = input;
  let negative = false;
  if (s !== '' && (s[0] === '-' || s[0] === '+')) {
    negative = s[0] === '-';
    s = s.slice(1);
  }
  if (s === '0') {
    return 0;
  }
  if (s === '') {
    throw new Error(`time: invalid duration "${original}"`);
  }
  let total = 0;
  while (s !== '') {
    const number = /^(\d*)(?:\.(\d*))?/.exec(s);
    const whole = number?.[1] ?? '';
    const fraction = number?.[2];
    if (whole === '' && (fraction === undefined || fraction === '')) {
      throw new Error(`time: invalid duration "${original}"`);
    }
    s = s.slice((number?.[0] ?? '').length);
    const unitMatch = /^[^\d.]+/.exec(s);
    if (!unitMatch) {
      throw new Error(`time: missing unit in duration "${original}"`);
    }
    const unitName = unitMatch[0];
    const unit = UNITS[unitName];
    if (unit === undefined) {
      throw new Error(`time: unknown unit "${unitName}" in duration "${original}"`);
    }
    s = s.slice(unitName.length);
    const value = Number(`${whole === '' ? '0' : whole}.${fraction ?? '0'}`);
    total += value * unit;
  }
  return negative ? -total : total;
}

/** Reports whether the string is a valid Go duration. */
export function isValidDuration(input: string): boolean {
  try {
    parseDuration(input);
    return true;
  } catch {
    return false;
  }
}

/** Port of Go's `time.Duration.String()` (`1h2m3.5s`, `150ms`, `0s`). */
export function formatDuration(nanoseconds: number): string {
  let d = Math.trunc(nanoseconds);
  if (d === 0) {
    return '0s';
  }
  const negative = d < 0;
  if (negative) {
    d = -d;
  }
  let result: string;
  if (d < SECOND) {
    if (d < MICROSECOND) {
      result = `${d}ns`;
    } else if (d < MILLISECOND) {
      result = `${trimFraction(d / MICROSECOND)}µs`;
    } else {
      result = `${trimFraction(d / MILLISECOND)}ms`;
    }
  } else {
    const hours = Math.floor(d / HOUR);
    const minutes = Math.floor((d % HOUR) / MINUTE);
    const seconds = (d % MINUTE) / SECOND;
    result = '';
    if (hours > 0) {
      result += `${hours}h`;
    }
    if (hours > 0 || minutes > 0) {
      result += `${minutes}m`;
    }
    result += `${trimFraction(seconds)}s`;
  }
  return negative ? `-${result}` : result;
}

function trimFraction(value: number): string {
  return value.toFixed(9).replace(/\.?0+$/, '');
}

/** Converts nanoseconds to milliseconds for timers. */
export function toMilliseconds(nanoseconds: number): number {
  return nanoseconds / MILLISECOND;
}
