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

describe('refresh', () => {
  const payload = (token: string) => JSON.parse(Buffer.from(token.split('.')[1] as string, 'base64url').toString('utf8'));

  it('renews a live session for the same wallet and keeps the sign-in time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
    const tokens = SessionTokens.fromEnv(STABLE_ENV);
    const first = tokens.issue(PUBKEY).token;
    const signedIn = payload(first).auth_time;
    vi.setSystemTime(new Date('2026-12-21T10:50:00Z'));
    const renewed = tokens.refresh(first);
    expect(renewed.publicKey).toBe(PUBKEY);
    expect(renewed.expiresIn).toBe(3600);
    expect(tokens.verify(renewed.token)).toBe(PUBKEY);
    expect(payload(renewed.token).auth_time).toBe(signedIn);
    expect(payload(renewed.token).exp).toBe(Math.floor(Date.parse('2026-12-21T11:50:00Z') / 1000));
  });

  it('never outlives the maximum age, and refuses once it is reached', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
    const tokens = SessionTokens.fromEnv({ ...STABLE_ENV, SESSION_MAX_AGE_SECONDS: '5400' });
    const first = tokens.issue(PUBKEY).token;
    vi.setSystemTime(new Date('2026-12-21T10:59:00Z'));
    const second = tokens.refresh(first);
    expect(second.expiresIn).toBe(1860); // 10:59 → 11:30, the 90 minutes after sign-in
    vi.setSystemTime(new Date('2026-12-21T11:29:59Z'));
    const third = tokens.refresh(second.token);
    expect(third.expiresIn).toBe(1);
    vi.setSystemTime(new Date('2026-12-21T11:29:59.500Z'));
    const error = (() => {
      try {
        tokens.refresh(tokens.issue(PUBKEY, 60, Math.floor(Date.parse('2026-12-21T10:00:00Z') / 1000) - 1).token);
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(SessionTokenError);
    expect((error as SessionTokenError).expired).toBe(true);
  });

  it('refuses an expired or forged token', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
    const tokens = SessionTokens.fromEnv(STABLE_ENV);
    const short = tokens.issue(PUBKEY, 60).token;
    vi.setSystemTime(new Date('2026-12-21T10:02:00Z'));
    expect(() => tokens.refresh(short)).toThrow(SessionTokenError);
    const other = SessionTokens.fromEnv({ SESSION_TOKEN_SECRET: 'b'.repeat(64) }).issue(PUBKEY).token;
    expect(() => tokens.refresh(other)).toThrow(/Signature verification failed/);
  });
});

