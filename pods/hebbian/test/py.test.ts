import { describe, expect, it } from 'vitest';

import {
  pyContains,
  pyFloat,
  pyFloatRepr,
  pyFormatFixed,
  pyGet,
  pyParseFloat,
  pyQuotePlus,
  pyRepr,
  pyRound,
  pySliceEnd,
  pyStr,
  pyStrSlice,
  pySum,
  pyTruthy,
} from '@/py';

describe('python compatibility helpers', () => {
  it('sums floats with compensation like CPython 3.12+', () => {
    expect(pySum([0.1, 0.2, 0.3])).toBe(0.6);
    expect(0.1 + 0.2 + 0.3).not.toBe(0.6);
    expect(pySum([1e100, 1.0, -1e100])).toBe(1.0);
    expect(pySum([])).toBe(0);
  });

  it('rounds exact binary ties to the even digit', () => {
    expect(pyRound(0.0625, 3)).toBe(0.062);
    expect(pyRound(0.125, 2)).toBe(0.12);
    expect(pyRound(0.375, 2)).toBe(0.38);
    expect(pyRound(2.675, 2)).toBe(2.67);
    expect(pyRound(2.665, 2)).toBe(2.67);
    expect(pyRound(2.5, 0)).toBe(2);
    expect(pyRound(3.5, 0)).toBe(4);
    expect(pyRound(0.12345, 3)).toBe(0.123);
    expect(pyFormatFixed(0.0625, 3)).toBe('0.062');
    expect(pyFormatFixed(0.5, 3)).toBe('0.500');
  });

  it('formats floats like repr()', () => {
    expect(pyFloatRepr(0.5)).toBe('0.5');
    expect(pyFloatRepr(1)).toBe('1.0');
    expect(pyFloatRepr(1e16)).toBe('1e+16');
    expect(pyFloatRepr(1e15)).toBe('1000000000000000.0');
    expect(pyFloatRepr(0.0001)).toBe('0.0001');
    expect(pyFloatRepr(0.00001)).toBe('1e-05');
    expect(pyFloatRepr(-1.5e-7)).toBe('-1.5e-07');
  });

  it('parses floats with Python syntax', () => {
    expect(pyParseFloat(' 0.5\n')).toBe(0.5);
    expect(pyParseFloat('1_000.5')).toBe(1000.5);
    expect(pyParseFloat('-inf')).toBe(-Infinity);
    expect(pyParseFloat('1.')).toBe(1);
    expect(() => pyParseFloat('abc')).toThrow("could not convert string to float: 'abc'");
    expect(pyFloat(true)).toBe(1);
    expect(() => pyFloat(null)).toThrow("float() argument must be a string or a real number, not 'NoneType'");
  });

  it('formats values like str() and repr()', () => {
    expect(pyStr(null)).toBe('None');
    expect(pyStr(true)).toBe('True');
    expect(pyStr(3)).toBe('3');
    expect(pyRepr(['a', 1, null, { k: false }])).toBe("['a', 1, None, {'k': False}]");
  });

  it('follows Python truthiness, dict.get and slicing', () => {
    expect([null, false, 0, '', [], {}].map(pyTruthy)).toEqual([false, false, false, false, false, false]);
    expect(pyTruthy('0')).toBe(true);
    expect(pyGet({ a: null }, 'a', 1)).toBeNull();
    expect(pyGet({}, 'a', 1)).toBe(1);
    expect(() => pyGet(5, 'a', 1)).toThrow("'int' object has no attribute 'get'");
    expect(pySliceEnd([1, 2, 3], null)).toEqual([1, 2, 3]);
    expect(pySliceEnd([1, 2, 3], -1)).toEqual([1, 2]);
    expect(() => pySliceEnd([1], '2')).toThrow('slice indices must be integers or None or have an __index__ method');
    expect(pyStrSlice('a😀bc', 2)).toBe('a😀');
  });

  it('checks membership and quotes URLs like Python', () => {
    expect(pyContains({ error: 1 }, 'error')).toBe(true);
    expect(pyContains('an error happened', 'error')).toBe(true);
    expect(pyContains(['error'], 'error')).toBe(true);
    expect(() => pyContains(null, 'error')).toThrow("argument of type 'NoneType' is not iterable");
    expect(pyQuotePlus("rust & go ~ café!")).toBe('rust+%26+go+~+caf%C3%A9%21');
  });
});
