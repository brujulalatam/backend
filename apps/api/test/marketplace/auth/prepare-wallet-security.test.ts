import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createMarketplaceApp, type Harness, postJson, walletAuthHeader } from '@test/marketplace/support/app';

/**
 * Port of agent/tests/test_prepare_wallet_security.py: `/api/prepare-wallet`
 * needs X-Wallet-Auth, caller == target, a per-wallet mint cooldown, no
 * mainnet, and always reports `mint_error`. Every test boots a fresh app, so
 * the 3/hour limiter starts empty (the original called `limiter.reset()`).
 *
 * The original `_fresh_auth_header` signed the raw challenge bytes; since
 * SEP-53 (wallet_auth.py:69, commit f084a22) the Python server answers that
 * with 403 "Invalid wallet signature" before any of these checks. The headers
 * here are SEP-53 signatures.
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function authFor(wallet: Keypair): Record<string, string> {
  // Challenges must be issued by the server now; any string was accepted before.
  return { 'x-wallet-auth': walletAuthHeader(wallet, h!.challenge()) };
}

describe('auth required', () => {
  it('answers 401 without auth', async () => {
    h = await createMarketplaceApp();
    const wallet = Keypair.random();
    const resp = await h.request('/api/prepare-wallet', postJson({ public_key: wallet.publicKey() }));
    expect(resp.status).toBe(401);
  });

  it('answers 403 when the authenticated wallet is not the target', async () => {
    h = await createMarketplaceApp();
    const wallet = Keypair.random();
    const other = Keypair.random();
    const resp = await h.request('/api/prepare-wallet', postJson({ public_key: other.publicKey() }, authFor(wallet)));
    expect(resp.status).toBe(403);
    expect(String(((await resp.json()) as { detail: unknown }).detail)).toContain('does not match');
  });
});

describe('mainnet disable', () => {
  it('rejects on mainnet', async () => {
    h = await createMarketplaceApp();
    // monkeypatch.setattr(srv, "STELLAR_NETWORK", "public")
    h.settings.stellar.network = 'public';
    const wallet = Keypair.random();
    const resp = await h.request('/api/prepare-wallet', postJson({ public_key: wallet.publicKey() }, authFor(wallet)));
    expect(resp.status).toBe(403);
    expect(String(((await resp.json()) as { detail: unknown }).detail)).toContain('Mainnet');
  });
});

describe('per-wallet cooldown', () => {
  it('blocks a second mint', async () => {
    h = await createMarketplaceApp();
    const wallet = Keypair.random();
    // A real mint cannot succeed here, so the cooldown table is primed directly.
    await h.store.recordMint(wallet.publicKey());
    const resp = await h.request('/api/prepare-wallet', postJson({ public_key: wallet.publicKey() }, authFor(wallet)));
    expect(resp.status).toBe(429);
    expect(String(((await resp.json()) as { detail: unknown }).detail).toLowerCase()).toContain('cooldown');
  });
});

describe('structured errors', () => {
  it('always includes the mint_error field', async () => {
    // ORCHESTRATOR_SECRET_KEY is unset in the harness ("orchestrator not configured").
    h = await createMarketplaceApp({ env: { ORCHESTRATOR_SECRET_KEY: undefined } });
    const wallet = Keypair.random();
    const resp = await h.request('/api/prepare-wallet', postJson({ public_key: wallet.publicKey() }, authFor(wallet)));
    expect(resp.status).toBe(200);
    // May be null when the trustline branch ran instead; the key is still required.
    expect(await resp.json()).toHaveProperty('mint_error');
  });
});
