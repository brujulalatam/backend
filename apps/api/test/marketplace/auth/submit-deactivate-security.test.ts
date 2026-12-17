import { Account, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createMarketplaceApp, type Harness, postJson, walletAuthHeader } from '@test/marketplace/support/app';

/**
 * Port of agent/tests/test_submit_deactivate_security.py: real wallet auth,
 * registry ownership, and the signed XDR's source bound to the caller.
 * `patch.object(srv, "list_active_full", ...)` becomes `h.mockRegistry(...)`.
 *
 * The original `_auth_header` signed the raw challenge bytes; since SEP-53
 * (wallet_auth.py:69, commit f084a22) the Python server answers that with
 * 403 "Invalid wallet signature" before any of these checks. The headers
 * here are SEP-53 signatures.
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** A challenge issued by the server (the original made one up, which is refused now). */
function freshChallenge(): string {
  return h!.challenge();
}

describe('submit-deactivate auth', () => {
  it('answers 401 without auth', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/submit-deactivate', postJson({ signed_xdr: 'garbage', handle: 'adr-moderator' }));
    expect(resp.status).toBe(401);
  });

  it('no longer lets garbage auth through to the handler', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request(
      '/api/submit-deactivate',
      postJson({ signed_xdr: 'garbage', handle: 'adr-moderator' }, { 'x-wallet-auth': 'x' }),
    );
    expect([400, 401, 403]).toContain(resp.status);
  });

  it('answers 404 for an agent not in the registry', async () => {
    h = await createMarketplaceApp();
    h.mockRegistry([]);
    const wallet = Keypair.random();
    const resp = await h.request(
      '/api/submit-deactivate',
      postJson({ signed_xdr: 'x', handle: 'ghost-agent' }, { 'x-wallet-auth': walletAuthHeader(wallet, freshChallenge()) }),
    );
    expect(resp.status).toBe(404);
    expect(String(((await resp.json()) as { detail: unknown }).detail).toLowerCase()).toContain('not found');
  });

  it("answers 403 when the caller does not own the agent", async () => {
    h = await createMarketplaceApp();
    const otherOwner = Keypair.random().publicKey();
    h.mockRegistry([{ handle: 'adr-moderator', agent: otherOwner }]);
    const wallet = Keypair.random();
    const resp = await h.request(
      '/api/submit-deactivate',
      postJson({ signed_xdr: 'x', handle: 'adr-moderator' }, { 'x-wallet-auth': walletAuthHeader(wallet, freshChallenge()) }),
    );
    expect(resp.status).toBe(403);
    expect(String(((await resp.json()) as { detail: unknown }).detail).toLowerCase()).toContain('owner');
  });

  it("answers 403 when the signed XDR's source is not the caller", async () => {
    h = await createMarketplaceApp();
    const other = Keypair.random();
    const tx = new TransactionBuilder(new Account(other.publicKey(), '0'), {
      fee: '100',
      networkPassphrase: h.settings.stellar.passphrase,
    })
      .addOperation(Operation.manageData({ name: 'anything', value: 'x' }))
      .setTimeout(300)
      .build();
    tx.sign(other);

    const wallet = Keypair.random();
    h.mockRegistry([{ handle: 'adr-moderator', agent: wallet.publicKey() }]);
    const resp = await h.request(
      '/api/submit-deactivate',
      postJson(
        { signed_xdr: tx.toXDR(), handle: 'adr-moderator' },
        { 'x-wallet-auth': walletAuthHeader(wallet, freshChallenge()) },
      ),
    );
    expect(resp.status).toBe(403);
    expect(String(((await resp.json()) as { detail: unknown }).detail).toLowerCase()).toContain('source account');
  });
});
