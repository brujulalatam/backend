import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '@/marketplace/store/task-store';
import { b64json, createPaidApp, type PaidApp } from '@test/marketplace/auth/helpers';
import { REFRESH_CLAIM_PREFIX, REVOKED_SESSION_PREFIX } from '@/marketplace/auth/session-tokens';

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

// A paid request must come from the wallet that paid (the original took a
// payment from anyone): every request carrying PAYMENT-SIGNATURE here is
// authenticated as `payer`, and the facilitator reports `payer` as the payer.
const payer = Keypair.random().publicKey();
const paid = (app: PaidApp, signature: string): RequestInit => ({
  headers: { 'payment-signature': signature, authorization: `Bearer ${app.bearer(payer)}` },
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
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockResolvedValue({ success: true, txHash: 'abc123', wallet_address: payer });
    const res = await p.request('/paid', paid(p, b64json({ sig: 'valid' })));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: 'premium content' });
    expect(res.headers.get('payment-response')).not.toBeNull();
  });
});

describe('bad payments', () => {
  it('answers 402 to an invalid signature', async () => {
    p = await createPaidApp();
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockResolvedValue({ success: false, error: 'invalid signature' });
    const res = await p.request('/paid', paid(p, b64json({ sig: 'bad' })));
    expect(res.status).toBe(402);
  });

  it('answers 400 to a malformed signature header', async () => {
    p = await createPaidApp();
    const res = await p.request('/paid', paid(p, 'not-base64-!!!'));
    expect(res.status).toBe(400);
  });

  it('blocks a replayed nonce with 403', async () => {
    p = await createPaidApp();
    let calls = 0;
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockImplementation(async () => {
      calls += 1;
      return { success: true, txHash: `tx-${calls}`, nonce: 'reused-nonce-123', wallet_address: payer };
    });
    const sig = b64json({ sig: 'ok', nonce: 'reused-nonce-123' });
    const res1 = await p.request('/paid', paid(p, sig));
    expect(res1.status).toBe(200);
    const res2 = await p.request('/paid', paid(p, sig));
    expect(res2.status).toBe(403);
  });

  it('fails closed with 502 when the facilitator times out', async () => {
    p = await createPaidApp();
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockRejectedValue(
      Object.assign(new Error('facilitator unreachable'), { name: 'TimeoutError' }),
    );
    const res = await p.request('/paid', paid(p, b64json({ sig: 'ok' })));
    expect(res.status).toBe(502);
  });

  it('fails closed with 502 when the facilitator errors', async () => {
    p = await createPaidApp();
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockRejectedValue(new Error('facilitator internal error'));
    const res = await p.request('/paid', paid(p, b64json({ sig: 'ok' })));
    expect(res.status).toBe(502);
  });
});

describe('feature flag', () => {
  it('X402_ENABLED=false charges nothing, and still needs an approved wallet', async () => {
    p = await createPaidApp({ X402_ENABLED: 'false' });
    expect((await p.request('/paid')).status).toBe(401);
    const res = await p.request('/paid', { headers: { authorization: `Bearer ${p.bearer(Keypair.random().publicKey())}` } });
    expect(res.status).toBe(200);
  });
});

describe('payment bound to the authenticated wallet (security fix, no Python original)', () => {
  it('needs wallet auth once a PAYMENT-SIGNATURE is sent, before verifying it', async () => {
    p = await createPaidApp();
    const verify = vi.spyOn(p.x402, 'callFacilitatorVerify');
    const res = await p.request('/paid', { headers: { 'payment-signature': b64json({ sig: 'ok' }) } });
    expect(res.status).toBe(401);
    expect(verify).not.toHaveBeenCalled();
  });

  it("refuses someone else's copied payment without burning its nonce", async () => {
    p = await createPaidApp();
    const victim = Keypair.random().publicKey();
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockResolvedValue({
      success: true,
      txHash: 'victim-tx',
      nonce: 'victim-tx',
      wallet_address: victim,
    });
    const sig = b64json({ txHash: 'victim-tx' });
    const stolen = await p.request('/paid', paid(p, sig));
    expect(stolen.status).toBe(403);
    expect(await stolen.json()).toEqual({ detail: 'Payment was made by a different wallet than the authenticated one' });
    // The victim can still use her own payment.
    const own = await p.request('/paid', {
      headers: { 'payment-signature': sig, authorization: `Bearer ${p.bearer(victim)}` },
    });
    expect(own.status).toBe(200);
  });

  it('refuses a verification that does not name the payer', async () => {
    p = await createPaidApp();
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockResolvedValue({ success: true, txHash: 'abc' });
    const res = await p.request('/paid', paid(p, b64json({ sig: 'ok' })));
    expect(res.status).toBe(403);
  });

  it('keeps payment nonces past the 5-minute cleanup, unlike challenge nonces', async () => {
    p = await createPaidApp();
    const store = p.app.get(TaskStore);
    vi.spyOn(p.x402, 'callFacilitatorVerify').mockResolvedValue({
      success: true,
      txHash: 'old-tx',
      nonce: 'old-tx',
      wallet_address: payer,
    });
    expect((await p.request('/paid', paid(p, b64json({ txHash: 'old-tx' })))).status).toBe(200);
    await store.claimNonce('auth-challenge-x');
    // Everything is older than the TTL: only the challenge nonce goes.
    expect(await store.cleanupNonces(-1)).toBe(1);
    expect((await p.request('/paid', paid(p, b64json({ txHash: 'old-tx' })))).status).toBe(403);
  });

  it('keeps used refresh tokens and revoked sessions past the 5-minute cleanup', async () => {
    p = await createPaidApp();
    const store = p.app.get(TaskStore);
    await store.claimNonce(`${REFRESH_CLAIM_PREFIX}${'a'.repeat(32)}`);
    await store.claimNonce(`${REVOKED_SESSION_PREFIX}${'b'.repeat(32)}`);
    await store.claimNonce('auth-challenge-y');
    expect(await store.cleanupNonces(-1)).toBe(1);
    expect(await store.nonceSeenAt(`${REFRESH_CLAIM_PREFIX}${'a'.repeat(32)}`)).toEqual(expect.any(Number));
    expect(await store.nonceSeenAt(`${REVOKED_SESSION_PREFIX}${'b'.repeat(32)}`)).toEqual(expect.any(Number));
    expect(await store.nonceSeenAt('auth-challenge-y')).toBeNull();
  });
});
