import { describe, expect, it } from 'vitest';
import { decodeFirstJson, formatGoDuration, goField, goMarshal, goTimeJSON, goUnmarshal, parseGoDuration } from '@/common/go-json';

describe('goUnmarshal (json.Unmarshal wording)', () => {
  const cases: [string, string][] = [
    ['', 'unexpected end of JSON input'],
    ['not json', "invalid character 'o' in literal null (expecting 'u')"],
    ['{"a":1', 'unexpected end of JSON input'],
    ['{"a" 1}', "invalid character '1' after object key"],
    ['{"a":1 "b"}', `invalid character '"' after object key:value pair`],
    ['{,}', "invalid character ',' looking for beginning of object key string"],
    ['[1,]', "invalid character ']' looking for beginning of value"],
    ['[1 2]', "invalid character '2' after array element"],
    ['{"a":1} x', "invalid character 'x' after top-level value"],
    ['01', "invalid character '1' after top-level value"],
    ['-x', "invalid character 'x' in numeric literal"],
    ['1.e5', "invalid character 'e' after decimal point in numeric literal"],
    ['1e+', 'unexpected end of JSON input'],
    ['"a\\qb"', "invalid character 'q' in string escape code"],
    ['"\\u12G4"', "invalid character 'G' in \\u hexadecimal character escape"],
    ['"a\nb"', "invalid character '\\n' in string literal"],
    ['@', "invalid character '@' looking for beginning of value"],
  ];
  for (const [input, message] of cases) {
    it(`rejects ${JSON.stringify(input)}`, () => {
      expect(() => goUnmarshal(input)).toThrow(message);
    });
  }

  it('parses valid JSON', () => {
    expect(goUnmarshal(' {"a":[1,true,null]} ')).toEqual({ a: [1, true, null] });
  });
});

describe('decodeFirstJson (json.Decoder wording)', () => {
  it('reports EOF for an empty body and unexpected EOF for a truncated one', () => {
    expect(() => decodeFirstJson('  \n')).toThrow(/^EOF$/);
    expect(() => decodeFirstJson('{"a":')).toThrow('unexpected EOF');
  });

  it('ignores data after the first value', () => {
    expect(decodeFirstJson('{"a":1} trailing')).toEqual({ a: 1 });
    expect(decodeFirstJson('[1] [2]')).toEqual([1]);
  });

  it('reports syntax errors in the first value', () => {
    expect(() => decodeFirstJson('{"a" 1}')).toThrow("invalid character '1' after object key");
  });
});

describe('Go encoding helpers', () => {
  it('escapes HTML characters like json.Marshal', () => {
    expect(goMarshal({ s: '<a&b>' })).toBe('{"s":"\\u003ca\\u0026b\\u003e"}');
  });

  it('matches struct fields case-insensitively, last key winning', () => {
    expect(goField({ Tool: 'a', tool: 'b' }, 'tool')).toBe('b');
    expect(goField({ TOOL: 'x' }, 'tool')).toBe('x');
  });

  it('formats and parses Go durations', () => {
    expect(formatGoDuration(1500)).toBe('1.5s');
    expect(formatGoDuration(0.5566)).toBe('556.6µs');
    expect(formatGoDuration(90_000)).toBe('1m30s');
    expect(parseGoDuration('2h45m')).toBe(9_900_000);
    expect(() => parseGoDuration('5')).toThrow('time: missing unit in duration "5"');
  });

  it('formats UTC times like time.Time JSON', () => {
    expect(goTimeJSON(new Date('2026-01-02T03:04:05.120Z'))).toBe('2026-01-02T03:04:05.12Z');
    expect(goTimeJSON(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05Z');
  });
});
