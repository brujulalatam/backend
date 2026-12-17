import { Keypair } from '@stellar/stellar-sdk';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_TOKENS, SessionTokens } from '@/marketplace/auth/session-tokens';
import { createMarketplaceApp, type Harness, walletAuthHeader } from '@test/marketplace/support/app';

/**
 * Port of agent/tests/test_jwt_auth.py: `Authorization: Bearer <jwt>` on a
 * wallet-authenticated route (`GET /api/result/{id}/auth`), where 404 (task
 * missing) means auth passed.
 */
const SECRET_ENV = { SESSION_TOKEN_SECRET: 'a'.repeat(64) };
const PATH = '/api/result/nonexistent-task/auth';

let h: Harness | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await h?.close();
  h = undefined;
});

function realJwt(harness: Harness, sub = 'GABCD' + 'X'.repeat(51), ttl = 300): string {
  return harness.app.get<SessionTokens>(SESSION_TOKENS).issue(sub, ttl).token;
}

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

describe('Bearer JWT', () => {
  it('accepts a valid JWT (404 task not found, not 401)', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const token = realJwt(h, 'GTESTWALLET' + 'X'.repeat(45));
    const resp = await h.request(PATH, { headers: { authorization: `Bearer ${token}` } });
    expect(resp.status).toBe(404);
  });

  it('rejects an expired JWT with an "expired" message', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    // The original issued with ttl=1 and slept 2 s; the clock is moved instead.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date());
    const token = realJwt(h, undefined, 1);
    vi.setSystemTime(Date.now() + 2000);
    const resp = await h.request(PATH, { headers: { authorization: `Bearer ${token}` } });
    expect(resp.status).toBe(401);
    expect((await resp.text()).toLowerCase()).toContain('expired');
  });

  it('rejects a malformed JWT', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const resp = await h.request(PATH, { headers: { authorization: 'Bearer not.a.valid.jwt' } });
    expect(resp.status).toBe(401);
  });

  it('rejects an unsigned alg=none JWT (CVE-2015-9235)', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const header = b64urlJson({ alg: 'none', typ: 'JWT' });
    const payload = b64urlJson({ sub: 'attacker', exp: Math.trunc(Date.now() / 1000) + 300 });
    const resp = await h.request(PATH, { headers: { authorization: `Bearer ${header}.${payload}.` } });
    expect(resp.status).toBe(401);
  });

  it('rejects a JWT signed with another secret', async () => {
    const token = new SessionTokens('a'.repeat(64)).issue('GTEST' + 'X'.repeat(51)).token;
    h = await createMarketplaceApp({ env: { SESSION_TOKEN_SECRET: 'b'.repeat(64) } });
    const resp = await h.request(PATH, { headers: { authorization: `Bearer ${token}` } });
    expect(resp.status).toBe(401);
  });
});

describe('no auth', () => {
  it('answers 401 without credentials', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    expect((await h.request(PATH)).status).toBe(401);
  });

  it('rejects a Bearer prefix with an empty token', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const resp = await h.request(PATH, { headers: { authorization: 'Bearer ' } });
    expect(resp.status).toBe(401);
  });
});

describe('legacy X-Wallet-Auth coexists with Bearer', () => {
  it('still accepts X-Wallet-Auth (Format 1 signature)', async () => {
    h = await createMarketplaceApp({ env: SECRET_ENV });
    const kp = Keypair.random();
    const challenge = 'test-coexist-challenge-' + randomBytes(8).toString('hex');
    // The original signed the raw challenge bytes. Since SEP-53 was adopted
    // (wallet_auth.py:69, commit f084a22) the Python server itself answers
    // that with 403 "Invalid wallet signature", so the Python test no longer
    // passed either. Format 1 is now a SEP-53 signature, which is what this
    // test means to keep working.
    const resp = await h.request(PATH, { headers: { 'x-wallet-auth': walletAuthHeader(kp, challenge) } });
    expect(resp.status).toBe(404);
  });
});
