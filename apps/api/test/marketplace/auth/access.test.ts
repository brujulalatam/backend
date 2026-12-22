import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { X402Service } from '@/marketplace/x402/x402.service';
import { createMarketplaceApp, type Harness, postJson } from '@test/marketplace/support/app';

/** The waitlist on the routes that take money for an agent's work or start it. */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const wallet = Keypair.random().publicKey();

describe('a wallet nobody approved', () => {
  it('cannot fund or run an agent', async () => {
    h = await createMarketplaceApp();
    h.access.refused.add(wallet);
    const authorization = `Bearer ${h.bearer(wallet)}`;
    const routes: [string, RequestInit][] = [
      ['/api/submit-payment', postJson({}, { authorization })],
      ['/api/execute/t1', { headers: { authorization } }],
      ['/api/execute-team/t1', { headers: { authorization } }],
      ['/api/v2/escrows/build-create', postJson({}, { authorization })],
      ['/api/v2/escrows/t1/execute', postJson({}, { authorization })],
    ];
    for (const [path, init] of routes) expect([path, (await h.request(path, init)).status]).toEqual([path, 403]);
    // Reading a result it already paid for is not refused for being on the waitlist.
    expect((await h.request('/api/result/t1', { headers: { authorization } })).status).toBe(404);
    expect(h.chain.http.calls).toHaveLength(0);
  });

  it('is refused before its payment is looked at', async () => {
    h = await createMarketplaceApp();
    h.access.refused.add(wallet);
    const gate = vi.spyOn(h.app.get(X402Service), 'gate');
    const headers = { authorization: `Bearer ${h.bearer(wallet)}`, 'payment-signature': 'e30=' };
    for (const path of ['/api/hire', '/api/hire-team', '/api/debate', '/api/execute-a2a']) {
      expect([path, (await h.request(path, postJson({}, headers))).status]).toEqual([path, 403]);
    }
    expect(gate).not.toHaveBeenCalled();
  });

  it('is refused with payments turned off too', async () => {
    h = await createMarketplaceApp({ env: { X402_ENABLED: 'false' } });
    h.access.refused.add(wallet);
    const headers = { authorization: `Bearer ${h.bearer(wallet)}` };
    for (const path of ['/api/hire', '/api/hire-team', '/api/debate', '/api/execute-a2a']) {
      expect([path, (await h.request(path, postJson({}, headers))).status]).toEqual([path, 403]);
      expect([path, (await h.request(path, postJson({}))).status]).toEqual([path, 401]);
    }
  });
});

describe('POST /api/access/wallet', () => {
  it('links the wallet of an approved person, proven by both sessions', async () => {
    h = await createMarketplaceApp();
    const link = (token: string, walletToken: string) =>
      h!.request('/api/access/wallet', postJson({ wallet_token: walletToken }, { authorization: `Bearer ${token}` }));

    expect((await link('unknown', h.bearer(wallet))).status).toBe(401);
    expect((await link(h.access.signIn(7, 'pending'), h.bearer(wallet))).status).toBe(403);
    expect((await link(h.access.signIn(7), 'forged')).status).toBe(401);
    expect(h.access.linked.size).toBe(0);

    const linked = await link(h.access.signIn(7), h.bearer(wallet));
    expect(linked.status).toBe(200);
    expect(await linked.json()).toEqual({ wallet });
    expect(h.access.linked.get(wallet)).toBe(7);
  });
});
