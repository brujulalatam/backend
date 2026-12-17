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

export class SessionTokens {
  readonly defaultTtlSeconds: number;

  constructor(
    private readonly secret: string,
    ttlSeconds?: number,
  ) {
    this.defaultTtlSeconds = ttlSeconds ?? 3600;
  }

  static fromEnv(env: Env = process.env): SessionTokens {
    const ttlRaw = (env.SESSION_TOKEN_TTL_SECONDS ?? '3600').trim();
    if (!/^[+-]?\d+$/.test(ttlRaw)) throw new Error(`invalid SESSION_TOKEN_TTL_SECONDS: '${ttlRaw}'`);
    return new SessionTokens(loadSessionSecret(env), Number.parseInt(ttlRaw, 10));
  }

  /** A key for another purpose (e.g. sign-in challenges), derived from the session secret. */
  deriveKey(purpose: string): Buffer {
    return createHmac('sha256', this.secret).update(`brujula-derived-key\n${purpose}`).digest();
  }

  /** Issue a JWT bound to `publicKey`. Returns the token and its lifetime in seconds. */
  issue(publicKey: string, ttlSeconds?: number): { token: string; expiresIn: number } {
    const ttl = ttlSeconds ?? this.defaultTtlSeconds;
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = b64url(
      JSON.stringify({ sub: publicKey, iat: now, exp: now + ttl, jti: randomUUID().replace(/-/g, '') }),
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
      if (payload.exp <= now) throw new SessionTokenError('Signature has expired', true);
    }

    const sub = payload.sub;
    if (typeof sub !== 'string' || !sub) throw new SessionTokenError('Token missing sub claim');
    return sub;
  }
}

export const SESSION_TOKENS = Symbol('SESSION_TOKENS');
