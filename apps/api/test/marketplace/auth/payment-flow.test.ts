import { afterEach, describe, expect, it, vi } from 'vitest';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { createMarketplaceApp, type Harness, postJson } from '@test/marketplace/support/app';

/**
 * Port of agent/tests/test_payment_flow.py: the x402 quote on `/api/hire`,
 * `/api/build-payment`, and `/api/submit-payment` routing and auth order.
 *
 * The original also set ORCHESTRATOR_SECRET_KEY=PLACEHOLDER, which only
 * mattered for a build-payment that found its agent (it then raised on the
 * invalid secret); the orchestrator stays unset here.
 */
const ENV = {
  X402_ESCROW_CONTRACT: 'CDZ2YL6K2MWL72H6Q4L4JEXWNHV43EXUYEZWARLRQF7O36MFBZG4RSTR',
  X402_USDC_ADDRESS: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
  X402_ENABLED: 'true',
};
const HIRE_BODY = { agent_handle: 'test', task: 'research', budget_xlm: 5.0 };
const USER = 'GBZF3HIHM5NOWLNI6QHTOOXCNRMXGR76UHCVUQJXW5TGXN2AF3MQT5I';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('hire returns 402 with payment info', () => {
  it('answers 402', async () => {
    h = await createMarketplaceApp({ env: ENV });
    h.mockRegistry([]);
    expect((await h.request('/api/hire', postJson(HIRE_BODY))).status).toBe(402);
  });

  it('carries the PAYMENT-REQUIRED header', async () => {
    h = await createMarketplaceApp({ env: ENV });
    h.mockRegistry([]);
    const res = await h.request('/api/hire', postJson(HIRE_BODY));
    expect(res.headers.get('payment-required')).not.toBeNull();
  });

  it('quotes the price and the destination', async () => {
    h = await createMarketplaceApp({ env: ENV });
    h.mockRegistry([]);
    const res = await h.request('/api/hire', postJson(HIRE_BODY));
    const payload = JSON.parse(Buffer.from(String(res.headers.get('payment-required')), 'base64').toString('utf8'));
    expect(payload).toHaveProperty('price');
    expect(payload).toHaveProperty('payTo');
    expect(payload).toHaveProperty('token');
    expect(payload).toHaveProperty('network');
  });
});

describe('build-payment', () => {
  it('exists past the x402 gate (anything but 402)', async () => {
    h = await createMarketplaceApp({ env: ENV });
    h.mockRegistry([]);
    const res = await h.request(
      '/api/build-payment',
      postJson({ agent_handle: 'test', amount_usdc: '0.10', user_public_key: USER }),
    );
    expect([200, 404, 500, 503]).toContain(res.status);
  });

  it('requires user_public_key', async () => {
    h = await createMarketplaceApp({ env: ENV });
    const res = await h.request('/api/build-payment', postJson({ agent_handle: 'test', amount_usdc: '0.10' }));
    expect(res.status).toBe(422);
  });

  it('returns the XDR fields on 200', async () => {
    // The original only checked the fields `if res.status_code == 200`, which
    // never happened against its registry. The agent and the escrow builder
    // are faked so the 200 branch actually runs.
    h = await createMarketplaceApp({ env: ENV });
    h.mockRegistry([{ handle: 'test' }]);
    vi.spyOn(h.app.get(EscrowClient), 'buildEscrowTx').mockResolvedValue({ unsigned_xdr: 'AAAA_FAKE_XDR' } as Awaited<
      ReturnType<EscrowClient['buildEscrowTx']>
    >);
    const res = await h.request(
      '/api/build-payment',
      postJson({ agent_handle: 'test', amount_usdc: '0.10', user_public_key: USER }),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data).toHaveProperty('unsigned_xdr');
    expect(data).toHaveProperty('amount_usdc');
    expect(data).toHaveProperty('destination');
    expect(data).toHaveProperty('token');
  });
});

describe('submit-payment', () => {
  it('exists (not 405); unauthenticated it answers 401', async () => {
    h = await createMarketplaceApp({ env: ENV });
    const res = await h.request(
      '/api/submit-payment',
      postJson({ signed_xdr: 'FAKE_XDR', agent_handle: 'test', task: 'research', budget_xlm: 5.0 }),
    );
    expect(res.status).not.toBe(405);
    expect([401, 404, 502, 500]).toContain(res.status);
  });

  it('rejects unauthenticated callers before validating the body (401, not 422)', async () => {
    h = await createMarketplaceApp({ env: ENV });
    const res = await h.request('/api/submit-payment', postJson({ agent_handle: 'test', task: 'research', budget_xlm: 5.0 }));
    expect(res.status).toBe(401);
  });
});
