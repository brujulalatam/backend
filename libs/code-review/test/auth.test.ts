import { describe, expect, it } from 'vitest';
import { decrypt, deriveSessionKeys, encrypt, hashToken, randomToken, safeEqual, seal, unseal } from '@/auth/crypto';
import { RateLimiter } from '@/auth/rate-limit';
import { safeReturnTo } from '@/auth/return-to';
import { MAX_SESSION_SECONDS, sessionSeconds } from '@/auth/sessions.store';

const keys = deriveSessionKeys('a session secret of enough length');

describe('token encryption', () => {
  it('round-trips a GitHub token', () => {
    const sealed = encrypt('ghu_secret', keys.tokens);
    expect(sealed).not.toContain('ghu_secret');
    expect(decrypt(sealed, keys.tokens)).toBe('ghu_secret');
  });

  it('uses a fresh IV every time', () => {
    expect(encrypt('same', keys.tokens)).not.toBe(encrypt('same', keys.tokens));
  });

  it('refuses altered values and other keys', () => {
    const sealed = encrypt('ghu_secret', keys.tokens);
    const [version, iv, tag, body] = sealed.split('.');
    const flipped = Buffer.from(body!, 'base64url');
    flipped[0] = flipped[0]! ^ 1;
    expect(decrypt([version, iv, tag, flipped.toString('base64url')].join('.'), keys.tokens)).toBeNull();
    expect(decrypt(sealed, keys.cookie)).toBeNull();
    expect(decrypt(sealed, deriveSessionKeys('another secret').tokens)).toBeNull();
    expect(decrypt('garbage', keys.tokens)).toBeNull();
  });

  it('derives separate keys per purpose', () => {
    expect(keys.tokens.equals(keys.cookie)).toBe(false);
    expect(keys.tokens).toHaveLength(32);
  });
});

describe('sealed cookies', () => {
  it('expire', () => {
    const now = Date.now();
    const sealed = seal({ state: 'abc' }, keys.cookie, 60, now);
    expect(unseal(sealed, keys.cookie, now + 30_000)).toEqual({ state: 'abc' });
    expect(unseal(sealed, keys.cookie, now + 61_000)).toBeNull();
  });
});

describe('tokens', () => {
  it('are random and stored only as a SHA-256 hash', () => {
    const token = randomToken();
    expect(token).not.toBe(randomToken());
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(token)).not.toContain(token);
  });

  it('compare in constant time, lengths included', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('sessions', () => {
  it('last as long as the GitHub token, at most 8 hours', () => {
    expect(sessionSeconds(null)).toBe(MAX_SESSION_SECONDS - 60);
    expect(sessionSeconds(28_800)).toBe(28_740);
    expect(sessionSeconds(3_600)).toBe(3_540);
    expect(sessionSeconds(10)).toBe(60);
  });
});

describe('safeReturnTo', () => {
  it('keeps local dashboard paths', () => {
    expect(safeReturnTo('/code-review/r/acme/app')).toBe('/code-review/r/acme/app');
    expect(safeReturnTo('/code-review?notice=x#top')).toBe('/code-review?notice=x#top');
  });

  it('refuses everything that could leave the dashboard', () => {
    for (const path of [
      null,
      undefined,
      '',
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '/.//evil.example',
      '/a/..//evil.example',
      '/%2F/evil.example/..',
      'javascript:alert(1)',
      '/line\nbreak',
      `/${'a'.repeat(400)}`,
    ]) {
      const result = safeReturnTo(path);
      expect(result.startsWith('/')).toBe(true);
      expect(result.startsWith('//')).toBe(false);
      expect(new URL(result, 'https://app.example').origin).toBe('https://app.example');
    }
    expect(safeReturnTo('//evil.example')).toBe('/code-review');
    expect(safeReturnTo('/.//evil.example')).toBe('/code-review');
  });
});

describe('RateLimiter', () => {
  it('allows the limit per window and key', () => {
    const limiter = new RateLimiter(2, 1000);
    expect(limiter.hit('a', 0)).toBe(true);
    expect(limiter.hit('a', 10)).toBe(true);
    expect(limiter.hit('a', 20)).toBe(false);
    expect(limiter.hit('b', 20)).toBe(true);
    expect(limiter.hit('a', 1000)).toBe(true);
  });

  it('stays bounded', () => {
    const limiter = new RateLimiter(1, 1000, 3);
    for (let index = 0; index < 10; index += 1) limiter.hit(`k${index}`, 0);
    expect((limiter as unknown as { windows: Map<string, unknown> }).windows.size).toBeLessThanOrEqual(3);
  });
});
