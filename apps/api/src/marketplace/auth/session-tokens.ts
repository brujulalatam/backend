import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * Session JWTs: HS256, claims `sub` (Stellar address), `iat`, `exp`, `jti`.
 *
 * Ported from `research_agent.session_tokens` (PyJWT). The dashboard verifies
 * these tokens with the same shared `SESSION_TOKEN_SECRET`, so the wire format
 * is kept byte-compatible: compact JSON, base64url without padding.
 */
export const TESTNET_USDC_SAC = 'CDUQPQI6SCMDBWK4ZKBMJGMGSJHHO5ARKDW45M7GJSEFNC44RUPD2WJQ';

const SECRET_ENV = 'SESSION_TOKEN_SECRET';
const KNOWN_WEAK_SECRETS = new Set([
  'local-dev-session-secret-do-not-use-in-prod-32chars-min',
  'dev-session-secret-do-not-use-in-prod',
]);

type Env = Record<string, string | undefined>;

export class SessionTokenError extends Error {
  constructor(
    message: string,
    readonly expired = false,
  ) {
    super(message);
  }
}

function looksLikeTestnet(env: Env): boolean {
  const network = (env.STELLAR_NETWORK ?? 'testnet').trim().toLowerCase();
  if (network !== 'testnet') return false;
  const horizon = (env.STELLAR_HORIZON_URL ?? '').toLowerCase();
  if (horizon && !horizon.includes('testnet')) return false;
  const rpc = (env.STELLAR_RPC_URL ?? '').toLowerCase();
  if (rpc && !rpc.includes('testnet')) return false;
  const usdc = (env.X402_USDC_ADDRESS ?? '').trim();
  if (usdc && usdc !== TESTNET_USDC_SAC) return false;
  return true;
}

export function loadSessionSecret(env: Env = process.env): string {
  let secret = (env[SECRET_ENV] ?? '').trim();
  if (!secret) secret = randomBytes(32).toString('hex');
  if (secret.length < 32) {
    throw new Error(`${SECRET_ENV} must be at least 32 chars (got ${secret.length})`);
  }
  if (KNOWN_WEAK_SECRETS.has(secret) && !looksLikeTestnet(env)) {
    throw new Error(
      `${SECRET_ENV} is a known-public default but the environment does not consistently look like testnet ` +
        '(STELLAR_NETWORK, STELLAR_HORIZON_URL, STELLAR_RPC_URL, X402_USDC_ADDRESS). Rotate the secret.',
    );
  }
  return secret;
}

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

function fromB64url(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(segment)) throw new SessionTokenError('Invalid token segment encoding');
  return Buffer.from(segment, 'base64url');
}

/** How long a session can be renewed without signing in again, by default: 7 days. */
export const DEFAULT_SESSION_MAX_AGE_SECONDS = 7 * 24 * 3600;
/** The longest `SESSION_MAX_AGE_SECONDS` accepted: 30 days. */
export const MAX_SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600;
/**
 * Prefix of the single-use claims that mark a token as renewed or signed out (`TaskStore.claimNonce`).
 * They are kept `RENEWAL_CLAIM_TTL_SECONDS`, longer than any token can still be renewed (its session's
 * maximum age, at most 30 days), so a renewed token is never renewed again.
 */
export const RENEWAL_CLAIM_PREFIX = 'session-renewed:';
export const RENEWAL_CLAIM_TTL_SECONDS = MAX_SESSION_MAX_AGE_SECONDS + 24 * 3600;

/** What renewing a token takes: whose it is, its id (renewed once only), the sign-in time and the new lifetime. */
export interface Renewal {
  publicKey: string;
  jti: string;
  authTime: number;
  ttlSeconds: number;
}

function integerEnv(env: Env, name: string, fallback: string): number {
  const raw = (env[name] ?? fallback).trim();
  if (!/^[+-]?\d+$/.test(raw)) throw new Error(`invalid ${name}: '${raw}'`);
  return Number.parseInt(raw, 10);
}

export class SessionTokens {
  readonly defaultTtlSeconds: number;
  /** Seconds after the sign-in (`auth_time`) during which `refresh` renews a session. */
  readonly maxAgeSeconds: number;

  constructor(
    private readonly secret: string,
    ttlSeconds?: number,
    maxAgeSeconds?: number,
  ) {
    this.defaultTtlSeconds = ttlSeconds ?? 3600;
    this.maxAgeSeconds = maxAgeSeconds ?? DEFAULT_SESSION_MAX_AGE_SECONDS;
    if (!Number.isSafeInteger(this.maxAgeSeconds) || this.maxAgeSeconds <= 0 || this.maxAgeSeconds > MAX_SESSION_MAX_AGE_SECONDS) {
      throw new Error(`SESSION_MAX_AGE_SECONDS must be between 1 and ${MAX_SESSION_MAX_AGE_SECONDS}`);
    }
  }

  static fromEnv(env: Env = process.env): SessionTokens {
    return new SessionTokens(
      loadSessionSecret(env),
      integerEnv(env, 'SESSION_TOKEN_TTL_SECONDS', '3600'),
      integerEnv(env, 'SESSION_MAX_AGE_SECONDS', String(DEFAULT_SESSION_MAX_AGE_SECONDS)),
    );
  }

  /** A key for another purpose (e.g. sign-in challenges), derived from the session secret. */
  deriveKey(purpose: string): Buffer {
    return createHmac('sha256', this.secret).update(`brujula-derived-key\n${purpose}`).digest();
  }

  /**
   * Issue a JWT bound to `publicKey`. Returns the token and its lifetime in seconds. `authTime` is when
   * the wallet signed in (`auth_time`, kept across renewals); a new sign-in leaves it out. `renew_until`
   * says until when the session can be renewed, so the dashboard keeps its cookie that long.
   */
  issue(publicKey: string, ttlSeconds?: number, authTime?: number): { token: string; expiresIn: number } {
    const ttl = ttlSeconds ?? this.defaultTtlSeconds;
    const now = Math.floor(Date.now() / 1000);
    const signedIn = authTime ?? now;
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = b64url(
      JSON.stringify({
        sub: publicKey,
        iat: now,
        exp: now + ttl,
        auth_time: signedIn,
        renew_until: signedIn + this.maxAgeSeconds,
        jti: randomUUID().replace(/-/g, ''),
      }),
    );
    const signature = b64url(createHmac('sha256', this.secret).update(`${header}.${payload}`).digest());
    return { token: `${header}.${payload}.${signature}`, expiresIn: ttl };
  }

  /**
   * Verify a JWT and return its `sub`. Throws `SessionTokenError` on any
   * failure; `expired` is set when the only problem is the expiry, so callers
   * can answer "sign in again" rather than "invalid".
   */
  verify(token: string): string {
    const sub = this.decode(token).sub;
    if (typeof sub !== 'string' || !sub) throw new SessionTokenError('Token missing sub claim');
    return sub;
  }

  /**
   * What renewing a token takes, while its session is younger than `maxAgeSeconds` since the sign-in:
   * the dashboard renews it while the person works, and after a break (an expired token still renews
   * then), so the session does not end every hour. The new lifetime never reaches past that limit. The
   * caller claims `jti` first, so each token is renewed once: an older or copied token is refused, and a
   * stolen one cannot fork a second session. Then it calls `issue(publicKey, ttlSeconds, authTime)`.
   * Throws `SessionTokenError` (expired past the limit).
   */
  renewal(token: string): Renewal {
    const payload = this.decode(token, true);
    const publicKey = payload.sub;
    if (typeof publicKey !== 'string' || !publicKey) throw new SessionTokenError('Token missing sub claim');
    const jti = tokenIdOf(payload);
    if (!jti) throw new SessionTokenError('Token missing jti claim');
    const now = Math.floor(Date.now() / 1000);
    const authTime = typeof payload.auth_time === 'number' ? payload.auth_time : typeof payload.iat === 'number' ? payload.iat : 0;
    const left = authTime + this.maxAgeSeconds - now;
    if (left <= 0) throw new SessionTokenError('The session is too old to renew. Sign in again.', true);
    return { publicKey, jti, authTime, ttlSeconds: Math.min(this.defaultTtlSeconds, left) };
  }

  /** The `jti` of a token signed with this secret, expired or not (sign-out marks it); null otherwise. */
  tokenId(token: string): string | null {
    try {
      return tokenIdOf(this.decode(token, true));
    } catch {
      return null;
    }
  }

  /** The checked payload: signature, algorithm and time claims (all but the expiry with `allowExpired`). */
  private decode(token: string, allowExpired = false): Record<string, unknown> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new SessionTokenError('Not enough segments');
    const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];

    let header: unknown;
    try {
      header = JSON.parse(fromB64url(headerB64).toString('utf8'));
    } catch {
      throw new SessionTokenError('Invalid header');
    }
    if (!header || typeof header !== 'object' || (header as { alg?: unknown }).alg !== 'HS256') {
      throw new SessionTokenError('The specified alg value is not allowed');
    }

    const expected = createHmac('sha256', this.secret).update(`${headerB64}.${payloadB64}`).digest();
    const given = fromB64url(signatureB64);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new SessionTokenError('Signature verification failed');
    }

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(fromB64url(payloadB64).toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      payload = parsed as Record<string, unknown>;
    } catch {
      throw new SessionTokenError('Invalid payload');
    }

    const now = Date.now() / 1000;
    if ('iat' in payload) {
      if (typeof payload.iat !== 'number') throw new SessionTokenError('Issued At claim (iat) must be an integer.');
      if (payload.iat > now) throw new SessionTokenError('The token is not yet valid (iat)');
    }
    if ('nbf' in payload) {
      if (typeof payload.nbf !== 'number') throw new SessionTokenError('Not Before claim (nbf) must be an integer.');
      if (payload.nbf > now) throw new SessionTokenError('The token is not yet valid (nbf)');
    }
    if ('exp' in payload) {
      if (typeof payload.exp !== 'number') throw new SessionTokenError('Expiration Time claim (exp) must be an integer.');
      if (payload.exp <= now && !allowExpired) throw new SessionTokenError('Signature has expired', true);
    }
    return payload;
  }
}

function tokenIdOf(payload: Record<string, unknown>): string | null {
  return typeof payload.jti === 'string' && /^[0-9a-f]{32}$/.test(payload.jti) ? payload.jti : null;
}

export const SESSION_TOKENS = Symbol('SESSION_TOKENS');
