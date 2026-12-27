import { afterEach, describe, expect, it, vi } from 'vitest';
import { isProblem, loadSessionSecret, SessionTokens } from '@/marketplace/auth/session-tokens';

const ENV = { SESSION_TOKEN_SECRET: 'a'.repeat(64) };
const WALLET = `GABCD${'X'.repeat(51)}`;
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** The value of an answer that has to be good. */
function good<T extends object>(value: T) {
  if (isProblem(value)) throw new Error(value.reason);
  return value as Exclude<T, { problem: unknown }>;
}

describe('session tokens', () => {
  afterEach(() => void vi.useRealTimers());
  const tokens = SessionTokens.fromEnv(ENV);

  it('say whose they are for an hour', () => {
    vi.useFakeTimers({ now: new Date('2026-12-21T10:00:00Z') });
    const { token, expiresIn } = tokens.issue(WALLET);
    expect(expiresIn).toBe(3600);
    expect(tokens.verify(token)).toEqual({ wallet: WALLET });
    vi.setSystemTime(new Date('2026-12-21T11:00:01Z'));
    expect(tokens.verify(token)).toMatchObject({ problem: 'expired' });
    expect(tokens.issue(WALLET, 60).expiresIn).toBe(60);
  });

  it('are worth nothing when somebody touched or invented them', () => {
    const { token } = tokens.issue(WALLET);
    // Not "B": from "A" it only changes a padding bit, and the signature would stay the same.
    const touched = token.slice(0, -1) + (token.at(-1) !== 'A' ? 'A' : 'E');
    const invented = SessionTokens.fromEnv({ SESSION_TOKEN_SECRET: 'b'.repeat(64) }).startSession(WALLET);
    for (const bad of [touched, 'not.a.jwt', '', invented.token]) expect(tokens.verify(bad)).toMatchObject({ problem: 'invalid' });
    expect(tokens.readRefresh(invented.refreshToken)).toMatchObject({ problem: 'invalid' });
    expect(tokens.sessionIdOf(invented.refreshToken)).toBeNull();
    expect(tokens.sessionIdOf('a.b.c')).toBeNull();
  });

  it('come with one to renew them, and neither passes for the other', () => {
    vi.useFakeTimers({ now: new Date('2026-12-21T10:00:00Z') });
    const session = tokens.startSession(WALLET);
    expect(session).toMatchObject({ expiresIn: 3600, refreshExpiresIn: 7 * 24 * 3600 });
    const claims = good(tokens.readRefresh(session.refreshToken));
    expect(claims).toMatchObject({ publicKey: WALLET, authTime: at('2026-12-21T10:00:00Z'), exp: at('2026-12-28T10:00:00Z') });
    expect([tokens.sessionIdOf(session.token), tokens.sessionIdOf(session.refreshToken)]).toEqual([claims.sid, claims.sid]);
    expect(tokens.verify(session.refreshToken)).toMatchObject({ problem: 'invalid' });
    expect(tokens.readRefresh(session.token)).toMatchObject({ problem: 'invalid' });
  });

  it('renew the same session, never past its maximum age', () => {
    vi.useFakeTimers({ now: new Date('2026-12-21T10:00:00Z') });
    const short = SessionTokens.fromEnv({ ...ENV, SESSION_MAX_AGE_SECONDS: '18000' });
    const first = good(short.readRefresh(short.startSession(WALLET).refreshToken));
    vi.setSystemTime(new Date('2026-12-21T14:30:00Z'));
    const next = good(short.continueSession(first));
    expect(next.expiresIn).toBe(1800); // Until 15:00, five hours after the sign-in.
    const claims = good(short.readRefresh(next.refreshToken));
    expect(claims).toMatchObject({ sid: first.sid, authTime: first.authTime, exp: at('2026-12-21T15:00:00Z') });
    expect(claims.jti).not.toBe(first.jti);
    vi.setSystemTime(new Date('2026-12-21T15:00:00Z'));
    expect(short.continueSession(first)).toMatchObject({ problem: 'expired' });
    expect(short.readRefresh(next.refreshToken)).toMatchObject({ problem: 'expired' });
  });

  it('need a sensible maximum age', () => {
    for (const wrong of ['0', String(31 * 24 * 3600), '1h']) {
      expect(() => SessionTokens.fromEnv({ ...ENV, SESSION_MAX_AGE_SECONDS: wrong })).toThrow(/SESSION_MAX_AGE_SECONDS/);
    }
  });
});

describe('the secret that signs them', () => {
  const PUBLISHED = ['local-dev-session-secret-do-not-use-in-prod-32chars-min', 'dev-session-secret-do-not-use-in-prod'];

  it('has at least 32 characters', () => {
    expect(() => SessionTokens.fromEnv({ SESSION_TOKEN_SECRET: 'tooshort' })).toThrow(/at least 32 chars/);
  });

  it('is made up for this run when there is none', () => {
    const tokens = SessionTokens.fromEnv({});
    expect(tokens.verify(tokens.issue(WALLET).token)).toEqual({ wallet: WALLET });
  });

  it.each(PUBLISHED)('is never one we published on the public network: %s', (secret) => {
    expect(() => loadSessionSecret({ SESSION_TOKEN_SECRET: secret, STELLAR_NETWORK: 'public' })).toThrow(/known-public default/);
    expect(() => loadSessionSecret({ SESSION_TOKEN_SECRET: secret, STELLAR_NETWORK: 'testnet' })).not.toThrow();
  });
});
