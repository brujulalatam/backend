import { randomUUID } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { createMarketplaceApp, type Harness, postJson, walletAuthHeader } from '@test/marketplace/support/app';

/**
 * Port of agent/tests/test_deactivate_auth.py: deactivation never takes a
 * secret key; the owner gets an unsigned XDR and submits it signed.
 *
 * The original signed the raw challenge bytes for X-Wallet-Auth; since
 * SEP-53 (wallet_auth.py:69, commit f084a22) the Python server rejects that
 * with 403, so the header here is a SEP-53 signature.
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('old /api/deactivate', () => {
  it('rejects a body carrying a secret key', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request(
      '/api/deactivate',
      postJson({ agent_secret: 'S' + 'X'.repeat(55), handle: 'test-agent' }),
    );
    expect([401, 404, 422, 405]).toContain(resp.status);
  });

  // Skipped: the original iterated over every pydantic model in server.py
  // (`model_fields`) to assert none has an `agent_secret` field. That inspects
  // the Python module; the TS request schemas are module-private constants
  // in the controllers, with nothing equivalent to enumerate.
  it.skip('no request model carries an agent_secret field', () => {});
});

describe('POST /api/build-deactivate', () => {
  it('requires wallet auth', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/build-deactivate', postJson({ handle: 'test-agent' }));
    expect(resp.status).toBe(401);
  });

  it('returns the unsigned XDR to the owner', async () => {
    h = await createMarketplaceApp();
    const kp = Keypair.random();
    h.mockRegistry([{ handle: 'test-agent', agent: kp.publicKey() }]);
    vi.spyOn(h.app.get(ToolRegistry), 'buildDeactivateTx').mockResolvedValue({
      unsigned_xdr: 'AAAA_FAKE_XDR',
      handle: 'test-agent',
    });
    const challenge = `deactivate-${randomUUID().replace(/-/g, '')}`;
    const resp = await h.request(
      '/api/build-deactivate',
      postJson({ handle: 'test-agent' }, { 'x-wallet-auth': walletAuthHeader(kp, challenge) }),
    );
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as Record<string, unknown>;
    expect(data).toHaveProperty('unsigned_xdr');
    expect(data.handle).toBe('test-agent');
  });
});

describe('POST /api/submit-deactivate', () => {
  it('exists', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/submit-deactivate', postJson({ signed_xdr: 'FAKE_XDR', handle: 'test-agent' }));
    expect(resp.status).not.toBe(404);
  });

  it('does not accept a secret key', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/submit-deactivate', postJson({ agent_secret: 'SXXXXXXX', handle: 'test-agent' }));
    // The original made the request and asserted nothing. Without credentials
    // the auth gate answers before the body is even looked at.
    expect(resp.status).toBe(401);
  });
});
