import { afterEach, describe, expect, it, vi } from 'vitest';
import { b64json, createPaidApp, type PaidApp } from '@test/marketplace/auth/helpers';

/**
 * Port of agent/tests/test_x402_middleware.py: a tiny app with `GET /free`
 * and `GET /paid` behind the x402 gate (0.01 USDC). Monkeypatching
 * `_call_facilitator_verify` becomes a spy on `X402Service.callFacilitatorVerify`.
 */
let p: PaidApp | undefined;
afterEach(async () => {
  await p?.close();
  p = undefined;
});

describe('free endpoints', () => {
  it('pass through', async () => {
    p = await createPaidApp();
    const res = await p.request('/free');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});

describe('payment required', () => {
  it('answers 402 without a payment', async () => {
    p = await createPaidApp();
    expect((await p.request('/paid')).status).toBe(402);
  });

  it('includes the PAYMENT-REQUIRED quote', async () => {
    p = await createPaidApp();
    const res = await p.request('/paid');
    expect(res.status).toBe(402);
    const header = res.headers.get('payment-required');
    expect(header).not.toBeNull();
    const payload = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')) as Record<string, unknown>;
    expect(payload.price).toBe('0.01');
    expect(payload.network).toBe(p.settings.x402.network);
    expect(payload.payTo).toBe('GXXXXFAKEADDRESS');
    expect(payload).toHaveProperty('token');
    expect(payload).toHaveProperty('facilitatorUrl');
  });

  it('serves the resource for a valid signature, with PAYMENT-RESPONSE', async () => {
    p = await createPaidApp();
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockResolvedValue({ success: true, txHash: 'abc123' });
    const res = await p.request('/paid', { headers: { 'payment-signature': b64json({ sig: 'valid' }) } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: 'premium content' });
    expect(res.headers.get('payment-response')).not.toBeNull();
  });
});

describe('bad payments', () => {
  it('answers 402 to an invalid signature', async () => {
    p = await createPaidApp();
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockResolvedValue({ success: false, error: 'invalid signature' });
    const res = await p.request('/paid', { headers: { 'payment-signature': b64json({ sig: 'bad' }) } });
    expect(res.status).toBe(402);
  });

  it('answers 400 to a malformed signature header', async () => {
    p = await createPaidApp();
    const res = await p.request('/paid', { headers: { 'payment-signature': 'not-base64-!!!' } });
    expect(res.status).toBe(400);
  });

  it('blocks a replayed nonce with 403', async () => {
    p = await createPaidApp();
    let calls = 0;
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockImplementation(async () => {
      calls += 1;
      return { success: true, txHash: `tx-${calls}`, nonce: 'reused-nonce-123' };
    });
    const sig = b64json({ sig: 'ok', nonce: 'reused-nonce-123' });
    const res1 = await p.request('/paid', { headers: { 'payment-signature': sig } });
    expect(res1.status).toBe(200);
    const res2 = await p.request('/paid', { headers: { 'payment-signature': sig } });
    expect(res2.status).toBe(403);
  });

  it('fails closed with 502 when the facilitator times out', async () => {
    p = await createPaidApp();
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockRejectedValue(
      Object.assign(new Error('facilitator unreachable'), { name: 'TimeoutError' }),
    );
    const res = await p.request('/paid', { headers: { 'payment-signature': b64json({ sig: 'ok' }) } });
    expect(res.status).toBe(502);
  });

  it('fails closed with 502 when the facilitator errors', async () => {
    p = await createPaidApp();
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockRejectedValue(new Error('facilitator internal error'));
    const res = await p.request('/paid', { headers: { 'payment-signature': b64json({ sig: 'ok' }) } });
    expect(res.status).toBe(502);
  });
});

describe('feature flag', () => {
  it('X402_ENABLED=false makes the gate transparent', async () => {
    p = await createPaidApp({ X402_ENABLED: 'false' });
    const res = await p.request('/paid');
    expect(res.status).toBe(200);
  });
});
