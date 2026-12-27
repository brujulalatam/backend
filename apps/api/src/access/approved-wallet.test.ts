import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WALLET_EXAMPLE } from '@/modules/shared/fields';
import { createApi, type Harness, newWallet } from '@test/support/app';

describe('a wallet nobody approved', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createApi();
  });
  afterAll(() => h.close());

  it('cannot fund an agent, nor start one', async () => {
    const wallet = newWallet();
    h.access.refused.add(wallet);
    const calls: [string, unknown?][] = [
      ['POST /hires/submissions', { signed_xdr: 'AAAA', agent: 'writer', task: 'x' }],
      ['POST /hires/t1/execute'],
      ['POST /teams/t1/execute'],
      [
        'POST /escrows',
        { task: 'x', shares: [{ agent: 'writer', amount_usdc: '1' }], arbiter: WALLET_EXAMPLE, deadline_seconds: 3600, review_window_seconds: 3600 },
      ],
      ['POST /escrows/t1/execute'],
      ['POST /payments', { agent: 'writer', task: 'x' }],
      ['POST /payments/t1/execute'],
    ];
    for (const [route, body] of calls) expect([route, (await h.call(route, { wallet, body })).code]).toEqual([route, 'wallet_not_approved']);
    // What it already paid for is still its own.
    expect((await h.call('GET /hires/t1', { wallet })).status).toBe(404);
    expect(h.chain.http.calls).toHaveLength(0);
  });
});
