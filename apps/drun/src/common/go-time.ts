/** Go `time.Time` helpers. */

function makeZeroTime(): Date {
  const date = new Date(0);
  date.setUTCFullYear(1, 0, 1);
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

const ZERO_TIME_MS = makeZeroTime().getTime();

/** A new `Date` set to Go's zero `time.Time` (0001-01-01T00:00:00Z). */
export function zeroTime(): Date {
  return new Date(ZERO_TIME_MS);
}

/** Go `time.Time.IsZero()`. */
export function isZeroTime(date: Date | undefined): boolean {
  return date === undefined || date.getTime() === ZERO_TIME_MS;
}

/**
 * Parses an RFC 3339 timestamp as Go's `time.Parse(time.RFC3339Nano, s)` would accept it;
 * returns Go's zero time for an empty or invalid value (the JSON decoding default).
 */
export function parseGoTime(value: string | undefined | null): Date {
  if (!value) {
    return zeroTime();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? zeroTime() : date;
}
