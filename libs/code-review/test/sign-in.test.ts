import { describe, expect, it } from 'vitest';
import { CodeReviewAuthController, OAUTH_COOKIE } from '@/api/auth.controller';
import { deriveSessionKeys, hashToken, randomToken, seal, unseal } from '@/auth/crypto';
import type { AccessStore } from '@/access/access.store';
import type { RedeemOutcome, SessionsStore } from '@/auth/sessions.store';
import type { GrantsStore } from '@/auth/grants.store';
import type { TokenGrant, WebGitHub } from '@/github/web-github';
import { type ApiResponse, clientIp } from '@/http';
import type { WebUser } from '@/types';
import { errorOf, fakeRequest, testConfig } from '@test/helpers';

const config = testConfig();
const keys = deriveSessionKeys(config.sessionSecret!);
const user: WebUser = { id: 1, login: 'ana', name: null, avatarUrl: '' };

class FakeResponse {
  headers = new Map<string, unknown>();
  redirected: { status: number; url: string } | null = null;
  setHeader(name: string, value: unknown) {
    this.headers.set(name, value);
    return this;
  }
  redirect(status: number, url: string) {
    this.redirected = { status, url };
  }
  cookie(): string {
    const header = String(this.headers.get('set-cookie'));
    return header.slice(`${OAUTH_COOKIE}=`.length, header.indexOf(';'));
  }
}

function setup(outcome: RedeemOutcome = { status: 'unknown' }) {
  const created: Array<{ nonceHash: string }> = [];
  const redeemed: Array<{ ticket: string; nonce: string }> = [];
  const registered: string[] = [];
  const github: WebGitHub = {
    authorizeUrl: (state) => `https://github.com/login/oauth/authorize?state=${state}`,
    exchangeCode: async () => ({ token: 'ghu_x', expiresIn: 28_800, refreshToken: 'ghr_x', refreshExpiresIn: 15_000_000 }),
    refresh: async () => ({ token: 'ghu_y', expiresIn: 28_800 }),
    user: async () => user,
    repositories: async () => [],
    branches: async () => [],
    pullRequests: async () => [],
  };
  const sessions = {
    create: async (_user: WebUser, _token: string, _ttl: number, _keys: unknown, nonceHash: string) => (created.push({ nonceHash }), 'ticket-1'),
    redeem: async (ticket: string, nonce: string) => (redeemed.push({ ticket, nonce }), outcome),
  } as unknown as SessionsStore;
  const access = { register: async (person: WebUser) => void registered.push(person.login) } as unknown as AccessStore;
  const granted: string[] = [];
  const grants = { save: async (person: WebUser, grant: TokenGrant) => void granted.push(`${person.login}:${grant.refreshToken}`) } as unknown as GrantsStore;
  return { controller: new CodeReviewAuthController(config, github, sessions, access, grants), created, redeemed, registered, granted };
}

const asResponse = (response: FakeResponse) => response as unknown as ApiResponse;

describe('sign-in nonce (login CSRF)', () => {
  it('refuses to start sign-in without a strong nonce', async () => {
    const { controller } = setup();
    for (const nonce of [undefined, '', 'short', 'a'.repeat(42), `${'a'.repeat(43)}!`, 'a'.repeat(257)]) {
      expect(await errorOf(() => controller.start('/code-review', nonce, fakeRequest(), asResponse(new FakeResponse())))).toEqual({
        status: 400,
        code: 'invalid-nonce',
      });
    }
  });

  it('seals only the nonce hash into the state cookie', () => {
    const { controller } = setup();
    const nonce = randomToken(32);
    const response = new FakeResponse();
    controller.start('/code-review/r/acme/app', nonce, fakeRequest(), asResponse(response));
    expect(response.redirected?.status).toBe(302);
    const header = String(response.headers.get('set-cookie'));
    expect(header).toContain('HttpOnly');
    expect(header).toContain('Path=/v1/code-review/auth');
    expect(header).not.toContain(nonce);
    expect(unseal(response.cookie(), keys.cookie)).toMatchObject({ returnTo: '/code-review/r/acme/app', nonceHash: hashToken(nonce) });
  });

  it('stores the nonce hash with the ticket', async () => {
    const { controller, created, registered, granted } = setup();
    const nonce = randomToken(32);
    const start = new FakeResponse();
    controller.start('/code-review', nonce, fakeRequest(), asResponse(start));
    const state = new URL(start.redirected!.url).searchParams.get('state')!;
    const callback = new FakeResponse();
    await controller.callback('code-1', state, fakeRequest({ cookie: `${OAUTH_COOKIE}=${start.cookie()}` }), asResponse(callback));
    expect(created).toEqual([{ nonceHash: hashToken(nonce) }]);
    expect(registered).toEqual(['ana']);
    expect(granted).toEqual(['ana:ghr_x']);
    const target = new URL(callback.redirected!.url);
    expect(target.pathname).toBe('/code-review/auth/complete');
    expect(target.searchParams.get('ticket')).toBe('ticket-1');
  });

  it('fails a callback whose state cookie has no nonce', async () => {
    const { controller, created } = setup();
    const legacy = seal({ state: 'abc', returnTo: '/code-review' }, keys.cookie, 600);
    const callback = new FakeResponse();
    await controller.callback('code-1', 'abc', fakeRequest({ cookie: `${OAUTH_COOKIE}=${legacy}` }), asResponse(callback));
    expect(callback.redirected?.url).toBe('https://app.example/code-review?notice=sign-in-failed');
    expect(created).toHaveLength(0);
  });

  it('answers 400 invalid-ticket for another browser\'s nonce and 401 for an unknown ticket', async () => {
    const wrong = setup({ status: 'wrong-nonce' });
    expect(await errorOf(() => wrong.controller.ticket({ ticket: 't', nonce: 'n' }, fakeRequest()))).toEqual({ status: 400, code: 'invalid-ticket' });
    expect(wrong.redeemed).toEqual([{ ticket: 't', nonce: 'n' }]);
    const unknown = setup({ status: 'unknown' });
    expect(await errorOf(() => unknown.controller.ticket({ ticket: 't', nonce: 'n' }, fakeRequest()))).toEqual({ status: 401, code: 'unauthorized' });
    expect(await errorOf(() => unknown.controller.ticket({ ticket: 't' }, fakeRequest()))).toEqual({ status: 400, code: 'invalid-request' });
  });

  it('returns the token for the right nonce', async () => {
    const ok = setup({ status: 'redeemed', token: 'tok', expiresAt: '2026-12-17T20:00:00.000Z', user });
    expect(await ok.controller.ticket({ ticket: 't', nonce: 'n' }, fakeRequest())).toEqual({ token: 'tok', expiresAt: '2026-12-17T20:00:00.000Z', user });
  });
});

describe('client address for rate limits', () => {
  it('trusts only the X-Real-IP that nginx sets', () => {
    expect(clientIp(fakeRequest({ 'x-real-ip': '203.0.113.7' }))).toBe('203.0.113.7');
  });

  it('ignores headers a client can forge', () => {
    expect(clientIp(fakeRequest({ 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '2.2.2.2, 3.3.3.3' }))).toBe('10.0.0.1');
    expect(clientIp(fakeRequest({ 'x-real-ip': '203.0.113.7', 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '2.2.2.2' }))).toBe('203.0.113.7');
  });

  it('falls back to the socket address', () => {
    expect(clientIp(fakeRequest())).toBe('10.0.0.1');
    expect(clientIp(fakeRequest({ 'x-real-ip': '  ' }))).toBe('10.0.0.1');
  });

  it('keeps one limit per real client even when forged headers change', async () => {
    const { controller } = setup();
    let limited = 0;
    for (let index = 0; index < 25; index += 1) {
      const request = fakeRequest({ 'x-forwarded-for': `198.51.100.${index}`, 'cf-connecting-ip': `192.0.2.${index}` });
      const error = await errorOf(() => controller.start('/code-review', 'short', request, asResponse(new FakeResponse())));
      if (error.code === 'rate-limited') limited += 1;
    }
    expect(limited).toBe(5);
  });
});
