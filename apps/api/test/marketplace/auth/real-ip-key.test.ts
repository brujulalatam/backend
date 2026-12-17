import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { realIpKey } from '@/marketplace/http/rate-limiter';

/**
 * Port of agent/tests/test_real_ip_key.py: the rate-limit key is the
 * rightmost `X-Forwarded-For` entry (Front Door appends the real client),
 * so rotating the leftmost entries cannot dodge the limits.
 */
function makeRequest(xff: string | null = null, clientHost: string | null = '10.1.2.3'): Request {
  const headers: Record<string, string> = xff === null ? {} : { 'x-forwarded-for': xff };
  return {
    header: (name: string) => headers[name.toLowerCase()],
    socket: clientHost === null ? undefined : { remoteAddress: clientHost },
  } as unknown as Request;
}

describe('realIpKey', () => {
  it('uses the socket host without X-Forwarded-For', () => {
    expect(realIpKey(makeRequest(null, '10.1.2.3'))).toBe('10.1.2.3');
  });

  it('uses a single X-Forwarded-For value', () => {
    expect(realIpKey(makeRequest('203.0.113.7'))).toBe('203.0.113.7');
  });

  it('takes the rightmost segment over a spoofed leftmost one', () => {
    expect(realIpKey(makeRequest('1.2.3.4, 203.0.113.7'))).toBe('203.0.113.7');
  });

  it('takes the rightmost segment of a multi-hop chain', () => {
    expect(realIpKey(makeRequest('1.1.1.1, 2.2.2.2, 203.0.113.7'))).toBe('203.0.113.7');
  });

  it('keys one real client consistently while the leftmost entry rotates', () => {
    const keys = new Set<string>();
    for (let n = 0; n < 100; n++) keys.add(realIpKey(makeRequest(`10.0.0.${n}, 203.0.113.7`)));
    expect([...keys]).toEqual(['203.0.113.7']);
  });

  it('strips whitespace', () => {
    expect(realIpKey(makeRequest('1.2.3.4,  203.0.113.7  '))).toBe('203.0.113.7');
  });

  it('falls back to the socket host on an empty X-Forwarded-For', () => {
    expect(realIpKey(makeRequest('', '10.1.2.3'))).toBe('10.1.2.3');
  });

  it('answers "unknown" without a client', () => {
    expect(realIpKey(makeRequest(null, null))).toBe('unknown');
  });
});
