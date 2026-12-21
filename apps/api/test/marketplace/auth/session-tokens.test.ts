import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSessionSecret, SessionTokenError, SessionTokens } from '@/marketplace/auth/session-tokens';

/**
 * Port of agent/tests/test_session_tokens.py.
 *
 * The Python module read SESSION_TOKEN_SECRET at import and was reloaded per
 * test; here each test builds `SessionTokens.fromEnv(env)` from an explicit
 * environment, which is the same thing without the reload.
 */
const STABLE_ENV = { SESSION_TOKEN_SECRET: 'a'.repeat(64) };
const PUBKEY = 'GABCD' + 'X'.repeat(51);

afterEach(() => {
  vi.useRealTimers();
});

describe('issue', () => {
  it('returns a string token and the ttl', () => {
    const { token, expiresIn } = SessionTokens.fromEnv(STABLE_ENV).issue(PUBKEY);
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(50);
    expect(expiresIn).toBe(3600);
  });

  it('honours a custom ttl', () => {
    const { expiresIn } = SessionTokens.fromEnv(STABLE_ENV).issue(PUBKEY, 60);
    expect(expiresIn).toBe(60);
  });
});

describe('verify', () => {
  it('returns the public key', () => {
    const tokens = SessionTokens.fromEnv(STABLE_ENV);
    const { token } = tokens.issue(PUBKEY);
    expect(tokens.verify(token)).toBe(PUBKEY);
  });

  it('raises the expired error once the token is past its exp', () => {
    // The original issued with ttl=1 and slept 2 s; the clock is moved instead.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date());
    const tokens = SessionTokens.fromEnv(STABLE_ENV);
    const { token } = tokens.issue(PUBKEY, 1);
    vi.setSystemTime(Date.now() + 2000);
    let caught: unknown;
    try {
      tokens.verify(token);
    } catch (error) {
      caught = error;
    }
    // jwt.ExpiredSignatureError
    expect(caught).toBeInstanceOf(SessionTokenError);
    expect((caught as SessionTokenError).expired).toBe(true);
  });

  it('rejects a tampered signature', () => {
    const tokens = SessionTokens.fromEnv(STABLE_ENV);
    const { token } = tokens.issue(PUBKEY);
    // The original swapped the last char for "A" (or "B" when it already was
    // "A"). A->B only flips one of the two unused padding bits of the final
    // base64url char, so 1 run in 16 the "tampered" token still decoded to the
    // same signature. "E" flips a real bit.
    const tampered = token.slice(0, -1) + (token.at(-1) !== 'A' ? 'A' : 'E');
    expect(() => tokens.verify(tampered)).toThrow(SessionTokenError);
  });

  it('rejects a malformed token', () => {
    expect(() => SessionTokens.fromEnv(STABLE_ENV).verify('not.a.jwt')).toThrow(SessionTokenError);
  });

  it('rejects a token signed with another secret', () => {
    const { token } = SessionTokens.fromEnv({ SESSION_TOKEN_SECRET: 'a'.repeat(64) }).issue(PUBKEY);
    const other = SessionTokens.fromEnv({ SESSION_TOKEN_SECRET: 'b'.repeat(64) });
    expect(() => other.verify(token)).toThrow(SessionTokenError);
  });
});

describe('secret loading', () => {
  it('refuses a secret shorter than 32 chars', () => {
    expect(() => SessionTokens.fromEnv({ SESSION_TOKEN_SECRET: 'tooshort' })).toThrow(/at least 32 chars/);
  });

  it('generates an ephemeral secret when unset, valid for the process lifetime', () => {
    const tokens = SessionTokens.fromEnv({});
    const { token } = tokens.issue(PUBKEY);
    expect(tokens.verify(token)).toBe(PUBKEY);
  });
});

describe('known weak secret guard', () => {
  for (const weak of [
    'local-dev-session-secret-do-not-use-in-prod-32chars-min',
    'dev-session-secret-do-not-use-in-prod',
  ]) {
    it(`rejects "${weak}" on the public network`, () => {
      expect(() => loadSessionSecret({ SESSION_TOKEN_SECRET: weak, STELLAR_NETWORK: 'public' })).toThrow(
        /known-public default/,
      );
    });
  }

  it('allows a known weak secret on testnet (local dev convenience)', () => {
    const tokens = SessionTokens.fromEnv({
      SESSION_TOKEN_SECRET: 'local-dev-session-secret-do-not-use-in-prod-32chars-min',
      STELLAR_NETWORK: 'testnet',
    });
    const { token } = tokens.issue(PUBKEY);
    expect(tokens.verify(token)).toBe(PUBKEY);
  });

  it('allows a strong secret on the public network', () => {
    const tokens = SessionTokens.fromEnv({ SESSION_TOKEN_SECRET: 'z'.repeat(64), STELLAR_NETWORK: 'public' });
    const { token } = tokens.issue(PUBKEY);
    expect(tokens.verify(token)).toBe(PUBKEY);
  });
});

describe('sessions and refresh tokens', () => {
  const payload = (token: string) => JSON.parse(Buffer.from(token.split('.')[1] as string, 'base64url').toString('utf8'));
  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

  it('starts a session: an access token and a refresh token that share its id', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
    const tokens = SessionTokens.fromEnv(STABLE_ENV);
    const session = tokens.startSession(PUBKEY);
    expect(session.expiresIn).toBe(3600);
    expect(session.refreshExpiresIn).toBe(7 * 24 * 3600);
    expect(tokens.verify(session.token)).toBe(PUBKEY);
    const claims = tokens.readRefresh(session.refreshToken);
    expect(claims).toMatchObject({ publicKey: PUBKEY, authTime: at('2026-12-21T10:00:00Z'), exp: at('2026-12-28T10:00:00Z') });
    expect(payload(session.token).sid).toBe(claims.sid);
    expect(tokens.sessionIdOf(session.token)).toBe(claims.sid);
    expect(tokens.sessionIdOf(session.refreshToken)).toBe(claims.sid);
  });

  it('never takes one kind of token for the other', () => {
    const tokens = SessionTokens.fromEnv(STABLE_ENV);
    const session = tokens.startSession(PUBKEY);
    expect(() => tokens.verify(session.refreshToken)).toThrow(/Not an access token/);
    expect(() => tokens.readRefresh(session.token)).toThrow(/Not a refresh token/);
  });

  it('continues a session with the same id and sign-in time, never past its maximum age', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
    const tokens = SessionTokens.fromEnv({ ...STABLE_ENV, SESSION_MAX_AGE_SECONDS: '18000' });
    const first = tokens.readRefresh(tokens.startSession(PUBKEY).refreshToken);
    vi.setSystemTime(new Date('2026-12-21T14:30:00Z'));
    const next = tokens.continueSession(first);
    expect(next.expiresIn).toBe(1800); // up to 15:00, five hours after the sign-in
    const claims = tokens.readRefresh(next.refreshToken);
    expect(claims).toMatchObject({ sid: first.sid, authTime: first.authTime, exp: at('2026-12-21T15:00:00Z') });
    expect(claims.jti).not.toBe(first.jti);
    vi.setSystemTime(new Date('2026-12-21T15:00:00Z'));
    expect(() => tokens.continueSession(first)).toThrow(SessionTokenError);
    expect(() => tokens.readRefresh(next.refreshToken)).toThrow(SessionTokenError);
  });

  it('refuses a forged refresh token and reads no session id from it', () => {
    const tokens = SessionTokens.fromEnv(STABLE_ENV);
    const other = SessionTokens.fromEnv({ SESSION_TOKEN_SECRET: 'b'.repeat(64) }).startSession(PUBKEY).refreshToken;
    expect(() => tokens.readRefresh(other)).toThrow(/Signature verification failed/);
    expect(tokens.sessionIdOf(other)).toBeNull();
    expect(tokens.sessionIdOf('a.b.c')).toBeNull();
  });

  it('refuses a maximum age outside 1 second to 30 days', () => {
    expect(() => SessionTokens.fromEnv({ ...STABLE_ENV, SESSION_MAX_AGE_SECONDS: '0' })).toThrow(/SESSION_MAX_AGE_SECONDS/);
    expect(() => SessionTokens.fromEnv({ ...STABLE_ENV, SESSION_MAX_AGE_SECONDS: String(31 * 24 * 3600) })).toThrow(
      /SESSION_MAX_AGE_SECONDS/,
    );
    expect(() => SessionTokens.fromEnv({ ...STABLE_ENV, SESSION_MAX_AGE_SECONDS: '1h' })).toThrow(/SESSION_MAX_AGE_SECONDS/);
  });
});
