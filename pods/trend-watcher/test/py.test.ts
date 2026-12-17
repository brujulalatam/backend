import { describe, expect, it } from 'vitest';
import {
  pyGet,
  pyIter,
  pyJoin,
  pyLen,
  pyRepr,
  pySlice,
  pySplitWhitespace,
  pyStr,
  pyStrip,
  pyStripValue,
  pyTruthy,
} from '@/py';

describe('python helpers', () => {
  it('dict.get keeps stored nulls and raises on non-dicts', () => {
    expect(pyGet({ a: null }, 'a', 'x')).toBeNull();
    expect(pyGet({}, 'a', 'x')).toBe('x');
    expect(() => pyGet(['a'], 'a')).toThrow("'list' object has no attribute 'get'");
    expect(() => pyGet('s', 'a')).toThrow("'str' object has no attribute 'get'");
  });

  it('truthiness follows Python', () => {
    expect([null, 0, '', [], {}, false].map(pyTruthy)).toEqual([false, false, false, false, false, false]);
    expect([1, 'a', [0], { a: 1 }, true, Number.NaN].map(pyTruthy)).toEqual([true, true, true, true, true, true]);
  });

  it('str() and repr() of JSON values', () => {
    expect(pyStr('plain')).toBe('plain');
    expect(pyStr(null)).toBe('None');
    expect(pyStr(true)).toBe('True');
    expect(pyStr(1.5)).toBe('1.5');
    expect(pyStr(1e-5)).toBe('1e-05');
    expect(pyStr({ a: [1, 'x', null] })).toBe("{'a': [1, 'x', None]}");
    expect(pyRepr("it's")).toBe('"it\'s"');
  });

  it('strip, split and len use Python whitespace and code points', () => {
    expect(pyStrip('\x1c hi \x85')).toBe('hi');
    expect(pyStrip('- - trend -', '- ')).toBe('trend');
    expect(pySplitWhitespace(' a  b\tc\n')).toEqual(['a', 'b', 'c']);
    expect(pyLen('añ😀')).toBe(3);
    expect(() => pyStripValue(5)).toThrow("'int' object has no attribute 'strip'");
  });

  it('iteration, slicing and join', () => {
    expect(pyIter({ a: 1, b: 2 })).toEqual(['a', 'b']);
    expect(pySlice([1, 2, 3], 2)).toEqual([1, 2]);
    expect(pySlice('😀abc', 2)).toBe('😀a');
    expect(() => pyIter(3)).toThrow("'int' object is not iterable");
    expect(() => pySlice({}, 2)).toThrow("unhashable type: 'slice'");
    expect(() => pyLen(null)).toThrow("object of type 'NoneType' has no len()");
    expect(pyJoin(', ', ['a', 'b'])).toBe('a, b');
    expect(() => pyJoin(', ', ['a', 1])).toThrow('sequence item 1: expected str instance, int found');
    expect(() => pyJoin(', ', null)).toThrow('can only join an iterable');
  });
});
