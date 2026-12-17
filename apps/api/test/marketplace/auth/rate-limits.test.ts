import { afterEach, describe, expect, it } from 'vitest';
import { RateLimiter } from '@/marketplace/http/rate-limiter';
import { HireController } from '@/marketplace/routes/hire.controller';
import { createMarketplaceApp, type Harness, postJson } from '@test/marketplace/support/app';

/**
 * Port of agent/tests/test_rate_limits.py: the per-IP limit on
 * `/api/discover` (10/minute) and the CORS lockdown to the allowed origin.
 * Every test boots a fresh app, so the limiter starts empty (the original
 * called `limiter.reset()`).
 */
const DISCOVER_BODY = { task: 'test', capabilities: ['research'], budget_xlm: 1 };

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('/api/discover rate limit', () => {
  it('succeeds within the limit', async () => {
    h = await createMarketplaceApp();
    h.mockRegistry([]);
    for (let i = 0; i < 5; i++) {
      const resp = await h.request('/api/discover', postJson(DISCOVER_BODY));
      expect(resp.status, `call ${i + 1} failed`).toBe(200);
    }
  });

  it('answers 429 after 10 calls in a burst', async () => {
    h = await createMarketplaceApp();
    h.mockRegistry([]);
    let ok = 0;
    for (let i = 0; i < 15; i++) {
      const resp = await h.request('/api/discover', postJson(DISCOVER_BODY));
      if (resp.status === 200) ok += 1;
      else if (resp.status === 429) break;
    }
    expect(ok).toBe(10);
  });
});

describe('x402-gated endpoints have a limiter', () => {
  it('the limiter and the hire handler exist', async () => {
    h = await createMarketplaceApp();
    expect(h.app.get(RateLimiter)).toBeDefined();
    expect(typeof HireController.prototype.hire).toBe('function');
  });
});

describe('CORS', () => {
  it('allows the default origin', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/discover', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:3002', 'access-control-request-method': 'POST' },
    });
    expect([200, 204]).toContain(resp.status);
    expect(resp.headers.get('access-control-allow-origin')).toBe('http://localhost:3002');
  });

  it('neither echoes an arbitrary origin nor answers "*"', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/discover', {
      method: 'OPTIONS',
      headers: { origin: 'https://attacker.example.com', 'access-control-request-method': 'POST' },
    });
    const allowOrigin = resp.headers.get('access-control-allow-origin') ?? '';
    expect(allowOrigin).not.toBe('https://attacker.example.com');
    expect(allowOrigin).not.toBe('*');
  });
});
