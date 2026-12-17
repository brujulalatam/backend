import { describe, expect, it } from 'vitest';
import { HOUR, MICROSECOND, MILLISECOND, MINUTE, SECOND, formatDuration, parseDuration } from '@/common/duration';

// Cases from Go's time/time_test.go parseDurationTests.
describe('parseDuration', () => {
  it.each([
    ['0', 0],
    ['5s', 5 * SECOND],
    ['30s', 30 * SECOND],
    ['1478s', 1478 * SECOND],
    ['-5s', -5 * SECOND],
    ['+5s', 5 * SECOND],
    ['-0', 0],
    ['+0', 0],
    ['5.0s', 5 * SECOND],
    ['5.6s', 5 * SECOND + 600 * MILLISECOND],
    ['5.s', 5 * SECOND],
    ['.5s', 500 * MILLISECOND],
    ['1.0s', SECOND],
    ['1.00s', SECOND],
    ['1.004s', SECOND + 4 * MILLISECOND],
    ['100.00100s', 100 * SECOND + MILLISECOND],
    ['10ns', 10],
    ['11us', 11 * MICROSECOND],
    ['12µs', 12 * MICROSECOND],
    ['12μs', 12 * MICROSECOND],
    ['13ms', 13 * MILLISECOND],
    ['14s', 14 * SECOND],
    ['15m', 15 * MINUTE],
    ['16h', 16 * HOUR],
    ['3h30m', 3 * HOUR + 30 * MINUTE],
    ['10.5s4m', 4 * MINUTE + 10 * SECOND + 500 * MILLISECOND],
    ['-2m3.4s', -(2 * MINUTE + 3 * SECOND + 400 * MILLISECOND)],
    ['1h2m3s4ms5us6ns', HOUR + 2 * MINUTE + 3 * SECOND + 4 * MILLISECOND + 5 * MICROSECOND + 6],
    ['39h9m14.425s', 39 * HOUR + 9 * MINUTE + 14 * SECOND + 425 * MILLISECOND],
    ['30m', 30 * MINUTE],
  ])('parses %j', (input, expected) => {
    expect(parseDuration(input)).toBeCloseTo(expected, 0);
  });

  it.each(['', '3', '-', 's', '.', '-.', '.s', '+.s', '1d', 'invalid-duration', '1.5x'])('rejects %j', (input) => {
    expect(() => parseDuration(input)).toThrow(/time: /);
  });
});

describe('formatDuration', () => {
  it.each([
    [0, '0s'],
    [1, '1ns'],
    [1100, '1.1µs'],
    [2200 * MICROSECOND, '2.2ms'],
    [3300 * MILLISECOND, '3.3s'],
    [4 * MINUTE + 5 * SECOND, '4m5s'],
    [4 * MINUTE + 5001 * MILLISECOND, '4m5.001s'],
    [5 * HOUR + 6 * MINUTE + 7001 * MILLISECOND, '5h6m7.001s'],
    [8 * MINUTE + 1, '8m0.000000001s'],
    [-SECOND, '-1s'],
  ])('formats %d', (input, expected) => {
    expect(formatDuration(input)).toBe(expected);
  });
});
