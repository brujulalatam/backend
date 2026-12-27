import { describe, expect, it } from 'vitest';
import { formatUsdc, parseUsdc } from '@/marketplace/common/usdc';

describe('USDC amounts', () => {
  it('parses and formats 7-decimal amounts exactly', () => {
    expect(parseUsdc('2')).toBe(20_000_000n);
    expect(parseUsdc('0.0000001')).toBe(1n);
    expect(parseUsdc('12.5')).toBe(125_000_000n);
    expect(formatUsdc(125_000_000n)).toBe('12.5');
    expect(formatUsdc('1')).toBe('0.0000001');
    expect(() => parseUsdc('0.00000001')).toThrow();
    expect(() => parseUsdc('-1')).toThrow();
    expect(() => parseUsdc('1e3')).toThrow();
  });
});
