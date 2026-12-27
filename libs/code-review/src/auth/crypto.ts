import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { attempt } from '@brujula/http';

/** Separate keys for GitHub tokens at rest and for the OAuth state cookie, derived from one secret. */
export interface SessionKeys {
  tokens: Buffer;
  cookie: Buffer;
}

export function deriveSessionKeys(secret: string): SessionKeys {
  const derive = (purpose: string): Buffer => createHmac('sha256', secret).update(`brujula:code-review:${purpose}`).digest();
  return { tokens: derive('github-token'), cookie: derive('oauth-cookie') };
}

/** AES-256-GCM: `v1.<iv>.<tag>.<ciphertext>` in base64url. */
export function encrypt(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

/** The plain text, or null when the value was altered or encrypted with another key. */
export function decrypt(sealed: string, key: Buffer): string | null {
  const [version, iv, tag, body] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || body === undefined) return null;
  const plain = attempt(() => {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  });
  return plain ?? null;
}

/** Encrypts a value with an expiry; the result is cookie-safe (Lyzard's `seal`). */
export function seal(value: unknown, key: Buffer, ttlSeconds: number, now = Date.now()): string {
  return encrypt(JSON.stringify({ exp: Math.floor(now / 1000) + ttlSeconds, value }), key);
}

/** The sealed value, or null when it was forged, altered or has expired. */
export function unseal<T>(token: string, key: Buffer, now = Date.now()): T | null {
  const plain = decrypt(token, key);
  if (plain === null) return null;
  const parsed = attempt(() => JSON.parse(plain) as { exp?: number; value: T } | null);
  return typeof parsed?.exp === 'number' && parsed.exp > Math.floor(now / 1000) ? parsed.value : null;
}

/** Random, URL-safe. */
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

/** Tokens and tickets are stored only as this hash. */
export const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

export function safeEqual(a: string, b: string): boolean {
  // Hashing first keeps the comparison constant-time even when the lengths differ.
  const left = createHash('sha256').update(a, 'utf8').digest();
  const right = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(left, right) && a.length === b.length;
}
