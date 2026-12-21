import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createMarketplaceApp, type Harness, postJson } from '@test/marketplace/support/app';
import { signChallengeTx } from '@test/marketplace/auth/helpers';

/**
 * Port of agent/tests/test_session_endpoint.py: `POST /api/auth/session`
 * exchanges one signed challenge transaction for one session JWT.
 */
const SECRET_ENV = { SESSION_TOKEN_SECRET: 'a'.repeat(64) };

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('POST /api/auth/session', () => {
  it('is public: an empty body gets 422, not the auth gate 401', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const resp = await h.request('/api/auth/session', postJson({}));
    expect(resp.status).toBe(422);
  });

  it('returns a JWT for a valid signed challenge', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const kp = Keypair.random();
    const { challenge, signedXdr } = await signChallengeTx(h, kp);
    const resp = await h.request(
      '/api/auth/session',
      postJson({ publicKey: kp.publicKey(), challenge, signedXdr }),
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { token: unknown; token_type: unknown; expires_in: unknown };
    expect(body.token_type).toBe('Bearer');
    expect(body.expires_in).toBe(3600);
    expect(typeof body.token).toBe('string');
    expect(String(body.token).length).toBeGreaterThan(50);
  });

  it('issues a JWT that authenticates later requests (404 = auth passed)', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const kp = Keypair.random();
    const { challenge, signedXdr } = await signChallengeTx(h, kp);
    const exchange = await h.request(
      '/api/auth/session',
      postJson({ publicKey: kp.publicKey(), challenge, signedXdr }),
    );
    const { token } = (await exchange.json()) as { token: string };
    const resp = await h.request('/api/result/nonexistent-task/auth', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resp.status).toBe(404);
  });

  it('rejects a replayed challenge once a session was issued (strict single use)', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const kp = Keypair.random();
    const { challenge, signedXdr } = await signChallengeTx(h, kp);
    const body = { publicKey: kp.publicKey(), challenge, signedXdr };

    const first = await h.request('/api/auth/session', postJson(body));
    expect(first.status).toBe(200);
    const second = await h.request('/api/auth/session', postJson(body));
    expect(second.status).toBe(401);
  });

  it('rejects a signature for another public key (403)', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const signer = Keypair.random();
    const claimed = Keypair.random();
    // The challenge is issued for the claimed key (a challenge bound to the
    // signer's own key is refused earlier, with 401); the signature is not hers.
    const { challenge, signedXdr } = await signChallengeTx(h, signer, claimed.publicKey());
    const resp = await h.request(
      '/api/auth/session',
      postJson({ publicKey: claimed.publicKey(), challenge, signedXdr }),
    );
    expect(resp.status).toBe(403);
  });

  it('rejects a body with neither signature nor signedXdr (400)', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const resp = await h.request(
      '/api/auth/session',
      postJson({ publicKey: 'GTEST' + 'X'.repeat(51), challenge: 'nonce' }),
    );
    expect(resp.status).toBe(400);
  });
});

describe('POST /api/auth/refresh', () => {
  async function signIn(harness: Harness): Promise<string> {
    const kp = Keypair.random();
    const { challenge, signedXdr } = await signChallengeTx(harness, kp);
    const exchange = await harness.request('/api/auth/session', postJson({ publicKey: kp.publicKey(), challenge, signedXdr }));
    return ((await exchange.json()) as { token: string }).token;
  }
  const refresh = (harness: Harness, token?: string) =>
    harness.request('/api/auth/refresh', { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {} });

  it('renews a session token without a new signature', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const token = await signIn(h);
    const resp = await refresh(h, token);
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { token: string; expires_in: number; token_type: string };
    expect(body.token_type).toBe('Bearer');
    expect(body.expires_in).toBe(3600);
    expect(body.token).not.toBe(token);

    // The renewed token authenticates like the first one (404 = auth passed), and renews in turn.
    const later = await h.request('/api/result/nonexistent-task/auth', { headers: { authorization: `Bearer ${body.token}` } });
    expect(later.status).toBe(404);
    expect((await refresh(h, body.token)).status).toBe(200);
  });

  it('renews each token once: a copy used again is refused', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const token = await signIn(h);
    expect((await refresh(h, token)).status).toBe(200);
    const again = await refresh(h, token);
    expect(again.status).toBe(401);
    expect(((await again.json()) as { detail: string }).detail).toMatch(/already renewed or signed out/);
  });

  it('cannot renew a token after sign-out', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const token = await signIn(h);
    const out = await h.request('/api/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    expect(out.status).toBe(204);
    expect((await refresh(h, token)).status).toBe(401);
  });

  it('needs a valid token', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    expect((await refresh(h)).status).toBe(401);
    expect((await refresh(h, 'a.b.c')).status).toBe(401);
  });
});
