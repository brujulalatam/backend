import { describe, expect, it } from 'vitest';
import { deriveSessionKeys } from '@/auth/crypto';
import { SessionGuard } from '@/auth/session.guard';
import type { SessionContext, SessionsStore } from '@/auth/sessions.store';
import { BotAuthGuard } from '@/bot/bot-auth.guard';
import { errorOf, fakeRequest, httpContext, testConfig } from '@test/helpers';

describe('bot API auth', () => {
  const guard = new BotAuthGuard(testConfig());

  it('accepts the bot key as a bearer token', () => {
    expect(guard.canActivate(httpContext(fakeRequest({ authorization: 'Bearer bot-api-key-0123456789' })))).toBe(true);
  });

  it('refuses a missing, wrong or partial key', async () => {
    for (const authorization of [undefined, '', 'Bearer', 'Bearer wrong', 'Bearer bot-api-key-012345678', 'Basic bot-api-key-0123456789']) {
      const headers: Record<string, string> = authorization === undefined ? {} : { authorization };
      expect(await errorOf(() => guard.canActivate(httpContext(fakeRequest(headers))))).toEqual({ status: 401, code: 'unauthorized' });
    }
  });

  it('answers 503 when BOT_API_KEY is not set', async () => {
    const off = new BotAuthGuard(testConfig({ botApiKey: null }));
    expect(await errorOf(() => off.canActivate(httpContext(fakeRequest({ authorization: 'Bearer anything' }))))).toEqual({
      status: 503,
      code: 'not-configured',
    });
  });
});

describe('dashboard session auth', () => {
  const session: SessionContext = { sessionId: 's1', user: { id: 1, login: 'ana', name: null, avatarUrl: '' }, githubToken: 'ghu_x' };
  const sessions = {
    seen: [] as string[],
    async authenticate(token: string) {
      this.seen.push(token);
      return token === 'good-token' ? session : null;
    },
  };
  const guard = new SessionGuard(testConfig(), sessions as unknown as SessionsStore);

  it('puts the session on the request', async () => {
    const request = fakeRequest({ authorization: 'Bearer good-token' });
    expect(await guard.canActivate(httpContext(request))).toBe(true);
    expect(request.codeReview).toBe(session);
  });

  it('answers 401 without a live session', async () => {
    expect(await errorOf(() => guard.canActivate(httpContext(fakeRequest({ authorization: 'Bearer bad' }))))).toEqual({ status: 401, code: 'unauthorized' });
    expect(await errorOf(() => guard.canActivate(httpContext(fakeRequest())))).toEqual({ status: 401, code: 'unauthorized' });
  });

  it('answers 503 without CODE_REVIEW_SESSION_SECRET', async () => {
    const off = new SessionGuard(testConfig({ sessionSecret: null }), sessions as unknown as SessionsStore);
    expect(await errorOf(() => off.canActivate(httpContext(fakeRequest({ authorization: 'Bearer good-token' }))))).toEqual({ status: 503, code: 'not-configured' });
  });

  it('derives the keys from the session secret', () => {
    expect(deriveSessionKeys('session-secret-0123456789').tokens).toHaveLength(32);
  });
});
