import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  type Tokens = { token: string; refresh_token: string; expires_in: number; refresh_expires_in: number };
  async function signIn(harness: Harness): Promise<Tokens> {
    const kp = Keypair.random();
    const { challenge, signedXdr } = await signChallengeTx(harness, kp);
    const exchange = await harness.request('/api/auth/session', postJson({ publicKey: kp.publicKey(), challenge, signedXdr }));
    return (await exchange.json()) as Tokens;
  }
  const refresh = (harness: Harness, refreshToken: string) => harness.request('/api/auth/refresh', postJson({ refresh_token: refreshToken }));
  const authenticates = async (harness: Harness, token: string) =>
    (await harness.request('/api/result/nonexistent-task/auth', { headers: { authorization: `Bearer ${token}` } })).status === 404;

  it('the sign-in returns a refresh token that renews the session without a new signature', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const first = await signIn(h);
    expect(first.refresh_expires_in).toBe(7 * 24 * 3600);
    const resp = await refresh(h, first.refresh_token);
    expect(resp.status).toBe(200);
    const next = (await resp.json()) as Tokens & { token_type: string };
    expect(next.token_type).toBe('Bearer');
    expect(next.expires_in).toBe(3600);
    expect(next.refresh_token).not.toBe(first.refresh_token);
    expect(await authenticates(h, next.token)).toBe(true);
    expect((await refresh(h, next.refresh_token)).status).toBe(200);
  });

  it('an access token renews nothing, and a refresh token is no access token', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const first = await signIn(h);
    expect((await refresh(h, first.token)).status).toBe(401);
    expect(await authenticates(h, first.refresh_token)).toBe(false);
  });

  it('a refresh token used twice at once answers 409 and the session goes on', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const first = await signIn(h);
    const winner = (await (await refresh(h, first.refresh_token)).json()) as Tokens;
    expect((await refresh(h, first.refresh_token)).status).toBe(409);
    expect((await refresh(h, winner.refresh_token)).status).toBe(200);
  });

  it('a refresh token used again later revokes the whole session', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const first = await signIn(h);
    const owner = (await (await refresh(h, first.refresh_token)).json()) as Tokens;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 120_000);
    try {
      const copy = await refresh(h, first.refresh_token);
      expect(copy.status).toBe(401);
      expect((await refresh(h, owner.refresh_token)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sign-out revokes the session, from either token', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    for (const pick of ['refresh', 'access'] as const) {
      const session = await signIn(h);
      const out =
        pick === 'refresh'
          ? await h.request('/api/auth/logout', postJson({ refresh_token: session.refresh_token }))
          : await h.request('/api/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${session.token}` } });
      expect(out.status).toBe(204);
      expect((await refresh(h, session.refresh_token)).status).toBe(401);
    }
    expect((await h.request('/api/auth/logout', postJson({ refresh_token: 'a.b.c' }))).status).toBe(204);
  });

  it('needs a valid refresh token', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    expect((await h.request('/api/auth/refresh', postJson({}))).status).toBe(401);
    expect((await refresh(h, 'a.b.c')).status).toBe(401);
  });
});
