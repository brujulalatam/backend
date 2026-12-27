import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { parseJson } from '@brujula/http';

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

/** Why a token is not accepted. Only an expired one can be renewed. */
export interface TokenProblem {
  problem: 'invalid' | 'expired';
  reason: string;
}

const invalid = (reason: string): TokenProblem => ({ problem: 'invalid', reason });
const expired = (reason: string): TokenProblem => ({ problem: 'expired', reason });

export function isProblem(value: object): value is TokenProblem {
  return 'problem' in value;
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

/** The JSON object of a segment, or null. */
function objectIn(segment: string): Record<string, unknown> | null {
  const value = /^[A-Za-z0-9_-]+$/.test(segment) ? parseJson(Buffer.from(segment, 'base64url').toString('utf8')) : null;
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** How long a session can be renewed without signing in again, by default: 7 days. */
export const DEFAULT_SESSION_MAX_AGE_SECONDS = 7 * 24 * 3600;
/** The longest `SESSION_MAX_AGE_SECONDS` accepted: 30 days. */
export const MAX_SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600;
/**
 * Claims in the `nonces` table (`TaskStore.claimNonce`) that keep the refresh tokens single-use:
 * `session-refresh:<jti>` marks a used refresh token and `session-revoked:<sid>` a session that was
 * signed out or whose refresh token was reused. They are kept `SESSION_CLAIM_TTL_SECONDS`, longer than
 * any refresh token lives (at most 30 days).
 */
export const REFRESH_CLAIM_PREFIX = 'session-refresh:';
export const REVOKED_SESSION_PREFIX = 'session-revoked:';
export const SESSION_CLAIM_PREFIXES = [REFRESH_CLAIM_PREFIX, REVOKED_SESSION_PREFIX] as const;
export const SESSION_CLAIM_TTL_SECONDS = MAX_SESSION_MAX_AGE_SECONDS + 24 * 3600;

/** One signed-in session: who, since when, and the id shared by all its tokens. */
export interface SessionRef {
  publicKey: string;
  sid: string;
  authTime: number;
}

/** A checked refresh token. */
export interface RefreshClaims extends SessionRef {
  jti: string;
  /** When the session ends for good: `auth_time` plus the maximum age. */
  exp: number;
}

/** The tokens of a session: a Bearer access token and the refresh token that renews it. */
export interface IssuedSession {
  token: string;
  expiresIn: number;
  refreshToken: string;
  refreshExpiresIn: number;
}

const REFRESH_TYPE = 'refresh';
const HEX_ID = /^[0-9a-f]{32}$/;
const newId = (): string => randomUUID().replace(/-/g, '');

function integerEnv(env: Env, name: string, fallback: string): number {
  const raw = (env[name] ?? fallback).trim();
  if (!/^[+-]?\d+$/.test(raw)) throw new Error(`invalid ${name}: '${raw}'`);
  return Number.parseInt(raw, 10);
}

export class SessionTokens {
  readonly defaultTtlSeconds: number;
  /** Seconds after the sign-in (`auth_time`) during which a refresh token renews the session. */
  readonly maxAgeSeconds: number;
  /** Signs refresh tokens, so no verifier holding only the session secret takes one for a session. */
  private readonly refreshKey: Buffer;

  constructor(
    private readonly secret: string,
    ttlSeconds?: number,
    maxAgeSeconds?: number,
  ) {
    this.defaultTtlSeconds = ttlSeconds ?? 3600;
    this.maxAgeSeconds = maxAgeSeconds ?? DEFAULT_SESSION_MAX_AGE_SECONDS;
    this.refreshKey = this.deriveKey('session-refresh-token');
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

  /** Issue an access JWT bound to `publicKey`. Returns the token and its lifetime in seconds. */
  issue(publicKey: string, ttlSeconds?: number, session?: { sid: string; authTime: number }): { token: string; expiresIn: number } {
    const ttl = ttlSeconds ?? this.defaultTtlSeconds;
    const now = Math.floor(Date.now() / 1000);
    const token = this.sign({
      sub: publicKey,
      iat: now,
      exp: now + ttl,
      ...(session ? { auth_time: session.authTime, sid: session.sid } : {}),
      jti: newId(),
    });
    return { token, expiresIn: ttl };
  }

  /**
   * A sign-in: an access token and a refresh token that share a new session id. The refresh token
   * lives until the session's maximum age; it is never a Bearer (`verify` refuses it) and renews once.
   */
  startSession(publicKey: string): IssuedSession {
    const now = Math.floor(Date.now() / 1000);
    return this.tokensOf({ publicKey, sid: newId(), authTime: now }, this.maxAgeSeconds);
  }

  /** New tokens for an existing session, or why there are none: the access token never outlives the session. */
  continueSession(session: SessionRef): IssuedSession | TokenProblem {
    const left = session.authTime + this.maxAgeSeconds - Math.floor(Date.now() / 1000);
    return left > 0 ? this.tokensOf(session, left) : expired('The session is too old to renew');
  }

  private tokensOf(session: SessionRef, left: number): IssuedSession {
    const now = Math.floor(Date.now() / 1000);
    const access = this.issue(session.publicKey, Math.min(this.defaultTtlSeconds, left), session);
    const refreshToken = this.sign(
      {
        typ: REFRESH_TYPE,
        sub: session.publicKey,
        iat: now,
        exp: now + left,
        auth_time: session.authTime,
        sid: session.sid,
        jti: newId(),
      },
      this.refreshKey,
    );
    return { ...access, refreshToken, refreshExpiresIn: left };
  }

  /** The wallet of an access token, or what is wrong with it. A refresh token is refused. */
  verify(token: string): { wallet: string } | TokenProblem {
    const payload = this.decode(token);
    if (isProblem(payload)) return payload;
    const { typ, sub } = payload.claims;
    if (typ !== undefined) return invalid('Not an access token');
    return typeof sub === 'string' && sub ? { wallet: sub } : invalid('Token missing sub claim');
  }

  /** What a refresh token says (signature, expiry, type and claims checked), or what is wrong with it. */
  readRefresh(token: string): RefreshClaims | TokenProblem {
    const payload = this.decode(token, false, this.refreshKey);
    if (isProblem(payload)) return payload;
    const { typ, sub, sid, jti, auth_time: authTime, exp } = payload.claims;
    if (typ !== REFRESH_TYPE) return invalid('Not a refresh token');
    if (typeof sub !== 'string' || !sub) return invalid('Token missing sub claim');
    if (typeof sid !== 'string' || !HEX_ID.test(sid) || typeof jti !== 'string' || !HEX_ID.test(jti)) {
      return invalid('Token missing sid or jti claim');
    }
    if (typeof authTime !== 'number' || typeof exp !== 'number') return invalid('Token missing time claims');
    return { publicKey: sub, sid, jti, authTime, exp };
  }

  /**
   * The session id of a token signed with this secret, access or refresh, expired or not: signing out
   * revokes it. Null for anything else.
   */
  sessionIdOf(token: string): string | null {
    for (const key of [this.secret, this.refreshKey]) {
      const payload = this.decode(token, true, key);
      if (isProblem(payload)) continue;
      const { sid } = payload.claims;
      return typeof sid === 'string' && HEX_ID.test(sid) ? sid : null;
    }
    return null;
  }

  private sign(claims: Record<string, unknown>, key: string | Buffer = this.secret): string {
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = b64url(JSON.stringify(claims));
    const signature = b64url(createHmac('sha256', key).update(`${header}.${payload}`).digest());
    return `${header}.${payload}.${signature}`;
  }

  /** The checked payload: signature, algorithm and time claims (all but the expiry with `allowExpired`). */
  private decode(
    token: string,
    allowExpired = false,
    key: string | Buffer = this.secret,
  ): { claims: Record<string, unknown> } | TokenProblem {
    const parts = token.split('.');
    if (parts.length !== 3) return invalid('Not enough segments');
    const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
    if (!/^[A-Za-z0-9_-]+$/.test(signatureB64)) return invalid('Invalid token segment encoding');
    if (objectIn(headerB64)?.alg !== 'HS256') return invalid('The specified alg value is not allowed');

    const signature = createHmac('sha256', key).update(`${headerB64}.${payloadB64}`).digest();
    const given = Buffer.from(signatureB64, 'base64url');
    if (given.length !== signature.length || !timingSafeEqual(given, signature)) return invalid('Signature verification failed');

    const claims = objectIn(payloadB64);
    if (!claims) return invalid('Invalid payload');
    const now = Date.now() / 1000;
    const { iat, nbf, exp } = claims;
    for (const [name, time] of Object.entries({ iat, nbf, exp })) {
      if (time !== undefined && typeof time !== 'number') return invalid(`The ${name} claim must be a number`);
    }
    if ((iat as number) > now || (nbf as number) > now) return invalid('The token is not valid yet');
    if ((exp as number) <= now && !allowExpired) return expired('The token expired');
    return { claims };
  }
}

export const SESSION_TOKENS = Symbol('SESSION_TOKENS');
