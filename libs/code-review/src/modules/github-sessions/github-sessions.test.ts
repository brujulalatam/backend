import { afterEach, describe, expect, it } from 'vitest';
import { AccessStore } from '@/access/access.store';
import { deriveSessionKeys, hashToken, randomToken, seal, unseal } from '@/auth/crypto';
import { GrantsStore } from '@/auth/grants.store';
import { type RedeemOutcome, SessionsStore } from '@/auth/sessions.store';
import type { TokenGrant } from '@/github/web-github';
import { OAUTH_COOKIE } from '@/modules/github-sessions/github-sessions.service';
import type { WebUser } from '@/types';
import { person, testApi, type TestApi } from '@test/app';
import { testConfig } from '@test/helpers';

const START = 'GET /api/v2/github-sessions/start';
const CALLBACK = 'GET /v1/code-review/auth/github/callback';
const CREATE = 'POST /api/v2/github-sessions';
const keys = deriveSessionKeys(testConfig().sessionSecret!);
const ana = person(1, 'ana');
const sealedOf = (header: string | null) => /^cr_oauth=([^;]*)/.exec(header ?? '')?.[1] ?? '';

describe('GitHub sessions', () => {
  let api: TestApi;
  afterEach(() => api.close());

  async function setup(outcome: RedeemOutcome = { status: 'unknown' }, options: Parameters<typeof testApi>[0] = {}) {
    const seen = { created: [] as string[], redeemed: [] as unknown[], registered: [] as string[], granted: [] as string[], revoked: [] as string[] };
    api = await testApi({
      github: {
        authorizeUrl: (state: string) => `https://github.com/login/oauth/authorize?state=${state}`,
        exchangeCode: async () => ({ token: 'ghu_x', expiresIn: 28_800, refreshToken: 'ghr_x', refreshExpiresIn: 15_000_000 }),
        user: async () => ana.user,
      },
      people: { 'token-of-ana': ana },
      replace: [
        [
          SessionsStore,
          {
            create: async (_user: WebUser, _token: string, _ttl: number, _keys: unknown, nonceHash: string) => (seen.created.push(nonceHash), 'ticket-1'),
            redeem: async (ticket: string, nonce: string) => (seen.redeemed.push({ ticket, nonce }), outcome),
            revoke: async (id: string) => void seen.revoked.push(id),
          },
        ],
        [AccessStore, { register: async (user: WebUser) => void seen.registered.push(user.login) }],
        [GrantsStore, { save: async (user: WebUser, grant: TokenGrant) => void seen.granted.push(`${user.login}:${grant.refreshToken}`) }],
      ],
      ...options,
    });
    return seen;
  }

  it('refuses to start without a strong nonce', async () => {
    await setup();
    for (const nonce of ['', 'short', 'a'.repeat(42), `${'a'.repeat(43)}!`, 'a'.repeat(257)]) {
      expect(await api.call(`${START}?nonce=${nonce}`)).toMatchObject({ status: 400, code: 'invalid_input', data: { errors: [{ field: 'nonce' }] } });
    }
    expect((await api.call(START)).code).toBe('invalid_input');
  });

  it('keeps only the hash of the nonce in the cookie of the sign-in', async () => {
    await setup();
    const nonce = randomToken(32);
    const { status, headers } = await api.call(`${START}?nonce=${nonce}&returnTo=/code-review/r/acme/app`);
    expect(status).toBe(302);
    expect(headers.get('cache-control')).toBe('no-store');
    const cookie = headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Path=/v1/code-review/auth');
    expect(cookie).not.toContain(nonce);
    expect(unseal(sealedOf(cookie), keys.cookie)).toMatchObject({ returnTo: '/code-review/r/acme/app', nonceHash: hashToken(nonce) });
  });

  it('comes back from GitHub with a ticket tied to the nonce', async () => {
    const seen = await setup();
    const nonce = randomToken(32);
    const start = await api.call(`${START}?nonce=${nonce}&returnTo=/code-review`);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const back = await api.call(`${CALLBACK}?code=code-1&state=${state}`, { headers: { cookie: `${OAUTH_COOKIE}=${sealedOf(start.headers.get('set-cookie'))}` } });
    expect(back.status).toBe(303);
    const target = new URL(back.headers.get('location')!);
    expect(target.origin + target.pathname).toBe('https://app.example/code-review/auth/complete');
    expect(Object.fromEntries(target.searchParams)).toEqual({ ticket: 'ticket-1', returnTo: '/code-review' });
    expect(seen).toMatchObject({ created: [hashToken(nonce)], registered: ['ana'], granted: ['ana:ghr_x'] });
  });

  it('ends in a notice when the browser is not the one that started', async () => {
    const seen = await setup();
    const withoutNonce = seal({ state: 'abc', returnTo: '/code-review' }, keys.cookie, 600);
    const attempts: Record<string, string>[] = [{}, { cookie: `${OAUTH_COOKIE}=${withoutNonce}` }, { cookie: `${OAUTH_COOKIE}=forged` }];
    for (const headers of attempts) {
      const back = await api.call(`${CALLBACK}?code=code-1&state=abc`, { headers });
      expect(back.headers.get('location')).toBe('https://app.example/code-review?notice=sign-in-failed');
    }
    expect(seen.created).toHaveLength(0);
  });

  it('opens the session with the ticket and its nonce', async () => {
    const seen = await setup({ status: 'redeemed', token: 'tok', expiresAt: '2026-12-17T20:00:00.000Z', user: ana.user });
    expect(await api.call(CREATE, { body: { ticket: 't', nonce: 'n' } })).toMatchObject({
      status: 201,
      code: 'created',
      data: { token: 'tok', expiresAt: '2026-12-17T20:00:00.000Z', user: ana.user },
    });
    expect(seen.redeemed).toEqual([{ ticket: 't', nonce: 'n' }]);
    expect(await api.call(CREATE, { body: { ticket: 't' } })).toMatchObject({ status: 400, data: { errors: [{ field: 'nonce' }] } });
  });

  it('refuses the nonce of another browser and a ticket that was used', async () => {
    await setup({ status: 'wrong-nonce' });
    expect(await api.call(CREATE, { body: { ticket: 't', nonce: 'n' } })).toMatchObject({ status: 400, code: 'ticket_invalid' });
    await api.close();
    await setup({ status: 'unknown' });
    expect(await api.call(CREATE, { body: { ticket: 't', nonce: 'n' } })).toMatchObject({ status: 401, code: 'ticket_expired' });
  });

  it('signs out', async () => {
    const seen = await setup();
    expect(await api.call('DELETE /api/v2/github-sessions/current', { token: 'token-of-ana' })).toMatchObject({ status: 200, data: { closed: true } });
    expect(seen.revoked).toEqual(['session-1']);
    expect(await api.call('DELETE /api/v2/github-sessions/current')).toMatchObject({ status: 401, code: 'github_session_required' });
  });

  it('says it is not set up without the settings of GitHub', async () => {
    await setup({ status: 'unknown' }, { github: null, people: undefined, config: { oauth: null, sessionSecret: null } });
    expect(await api.call(`${START}?nonce=${randomToken(32)}`)).toMatchObject({ status: 503, code: 'not_configured' });
    expect(await api.call(CREATE, { body: { ticket: 't', nonce: 'n' } })).toMatchObject({ status: 503, code: 'not_configured' });
    expect(await api.call('DELETE /api/v2/github-sessions/current', { token: 'x' })).toMatchObject({ status: 503, code: 'not_configured' });
  });

  it('counts the calls of an address, whatever headers it makes up', async () => {
    await setup();
    const codes: string[] = [];
    for (let index = 0; index < 22; index += 1) {
      const headers = { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': `198.51.100.${index}` };
      codes.push((await api.call(`${START}?nonce=short`, { headers })).code);
    }
    expect(codes.filter((code) => code === 'too_many_requests')).toHaveLength(2);
    expect((await api.call(`${START}?nonce=short`, { headers: { 'x-real-ip': '203.0.113.8' } })).code).toBe('invalid_input');
  });
});
