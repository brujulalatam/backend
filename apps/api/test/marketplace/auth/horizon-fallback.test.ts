import { afterEach, describe, expect, it, vi } from 'vitest';
import { X402Service } from '@/marketplace/x402/x402.service';
import { b64json, x402Unit } from '@test/marketplace/auth/helpers';

/**
 * Port of agent/tests/test_horizon_fallback.py: a facilitator outage must
 * fail closed, and the Horizon fallback must take more than the tx hash.
 * `patch.object(mw, ...)` becomes spies on the `X402Service` instance.
 */
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Horizon fallback security', () => {
  it('does not reach Horizon when the facilitator call itself is unavailable', async () => {
    const { x402 } = x402Unit();
    vi.spyOn(x402, 'callFacilitatorVerify').mockRejectedValue(
      Object.assign(new Error('facilitator down'), { name: 'ConnectionError' }),
    );
    const horizon = vi.spyOn(x402, 'verifyTxOnHorizon');
    const fakeSig = b64json({ txHash: 'abc123def456', nonce: 'test-nonce' });
    const fakePaymentRequired = b64json({ price: '1.00', payTo: 'GABCDEF' });

    try {
      await x402.callFacilitatorVerify(fakeSig, fakePaymentRequired);
    } catch {
      // ConnectionError, as patched
    }

    expect(horizon).not.toHaveBeenCalled();
  });

  it('verifyTxOnHorizon takes more than the tx hash (pay_to, amount, asset)', () => {
    // inspect.signature(...) in the original; Function.length counts the
    // parameters before the first one with a default (txHash, payTo, expectedAmount).
    expect(X402Service.prototype.verifyTxOnHorizon.length).toBeGreaterThan(1);
  });
});
