import { goUnmarshal } from '@/common/go-json';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Authenticator, Tenant } from '@/api/auth';

const HTTP_TIMEOUT_MS = 10_000;

function goQuote(s: string): string {
  return JSON.stringify(s);
}

/** Go's base64.URLEncoding.DecodeString after re-adding the padding the JWT stripped. */
export function base64UrlDecode(input: string): Buffer {
  let s = input;
  if (s.length % 4 === 2) s += '==';
  else if (s.length % 4 === 3) s += '=';
  const valid = /^[A-Za-z0-9_-]*={0,2}$/;
  if (!valid.test(s) || s.length % 4 !== 0) {
    let idx = s.search(/[^A-Za-z0-9_-]/);
    if (idx < 0) idx = s.length - (s.length % 4 === 1 ? 1 : 0);
    throw new Error(`illegal base64 data at input byte ${idx}`);
  }
  const padIdx = s.indexOf('=');
  if (padIdx >= 0 && padIdx < s.length - 2) throw new Error(`illegal base64 data at input byte ${padIdx}`);
  return Buffer.from(s.replace(/=+$/, ''), 'base64url');
}

function claimString(claims: Record<string, unknown>, key: string): string {
  const v = claims[key];
  return typeof v === 'string' ? v : '';
}

/** Keycloak RS256 bearer tokens checked against the realm's JWKS (Go: JWTAuthenticator). */
export class JwtAuthenticator implements Authenticator {
  readonly jwksURL: string;
  issuer: string;
  private jwksCache = new Map<string, KeyObject>();
  private cacheExpiry = 0;
  private readonly cacheTtlMs = 10 * 60_000;

  constructor(
    keycloakURL: string,
    realm: string,
    readonly audience: string,
  ) {
    this.jwksURL = `${keycloakURL}/realms/${realm}/protocol/openid-connect/certs`;
    this.issuer = `${keycloakURL}/realms/${realm}`;
  }

  /** Builds the authenticator and adopts the issuer from OIDC discovery when the realm answers. */
  static async create(keycloakURL: string, realm: string, audience: string): Promise<JwtAuthenticator> {
    const a = new JwtAuthenticator(keycloakURL, realm, audience);
    try {
      const resp = await fetch(`${keycloakURL}/realms/${realm}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (resp.status === 200) {
        const disc = (await resp.json()) as { issuer?: unknown };
        if (typeof disc?.issuer === 'string' && disc.issuer !== '') a.issuer = disc.issuer;
      }
    } catch {
      // Discovery is best effort, as in Go.
    }
    return a;
  }

  async authenticate(req: IncomingMessage): Promise<Tenant> {
    const raw = req.headers.authorization;
    const auth = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
    if (!auth.startsWith('Bearer ')) throw new Error('missing Bearer token');
    const tokenStr = auth.slice('Bearer '.length);
    if (tokenStr === '') throw new Error('empty Bearer token');
    let claims: Record<string, unknown>;
    try {
      claims = await this.validateToken(tokenStr);
    } catch (err) {
      throw new Error(`invalid token: ${(err as Error).message}`, { cause: err });
    }
    const tenant: Tenant = {
      id: claimString(claims, 'sub'),
      name: claimString(claims, 'preferred_username'),
      tier: 'free',
      createdAt: new Date(),
      metadata: {},
    };
    if (tenant.name === '') tenant.name = claimString(claims, 'email');
    const realmAccess = claims.realm_access;
    if (realmAccess && typeof realmAccess === 'object' && !Array.isArray(realmAccess)) {
      const roles = (realmAccess as Record<string, unknown>).roles;
      if (Array.isArray(roles)) {
        const roleStrs: string[] = [];
        for (const role of roles) {
          if (typeof role !== 'string') continue;
          roleStrs.push(role);
          if (role === 'paid' || role === 'pro' || role === 'enterprise') tenant.tier = role;
        }
        tenant.metadata!.roles = roleStrs.join(',');
      }
    }
    if (Array.isArray(claims.groups)) {
      tenant.metadata!.groups = claims.groups.filter((g): g is string => typeof g === 'string').join(',');
    }
    const email = claimString(claims, 'email');
    if (email !== '') tenant.metadata!.email = email;
    return tenant;
  }

  async validateToken(tokenStr: string): Promise<Record<string, unknown>> {
    const parts = tokenStr.split('.');
    if (parts.length !== 3) throw new Error('malformed JWT: expected 3 parts');
    let headerBytes: Buffer;
    try {
      headerBytes = base64UrlDecode(parts[0]);
    } catch (err) {
      throw new Error(`decode header: ${(err as Error).message}`, { cause: err });
    }
    let header: { kid?: unknown; alg?: unknown };
    try {
      header = goUnmarshal(headerBytes.toString('utf8')) as typeof header;
    } catch (err) {
      throw new Error(`parse header: ${(err as Error).message}`, { cause: err });
    }
    const alg = typeof header?.alg === 'string' ? header.alg : '';
    const kid = typeof header?.kid === 'string' ? header.kid : '';
    if (alg !== 'RS256') throw new Error(`unsupported algorithm: ${alg}`);
    let pubKey: KeyObject;
    try {
      pubKey = await this.getPublicKey(kid);
    } catch (err) {
      throw new Error(`get public key: ${(err as Error).message}`, { cause: err });
    }
    let signature: Buffer;
    try {
      signature = base64UrlDecode(parts[2]);
    } catch (err) {
      throw new Error(`decode signature: ${(err as Error).message}`, { cause: err });
    }
    const ok = verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), pubKey, signature);
    if (!ok) throw new Error('signature verification failed: crypto/rsa: verification error');
    let payloadBytes: Buffer;
    try {
      payloadBytes = base64UrlDecode(parts[1]);
    } catch (err) {
      throw new Error(`decode payload: ${(err as Error).message}`, { cause: err });
    }
    let claims: Record<string, unknown>;
    try {
      claims = goUnmarshal(payloadBytes.toString('utf8')) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`parse claims: ${(err as Error).message}`, { cause: err });
    }
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) throw new Error(`parse claims: json: cannot unmarshal into Go value of type map[string]interface {}`);
    if (typeof claims.exp === 'number' && Math.trunc(claims.exp) * 1000 < Date.now()) throw new Error('token expired');
    if (typeof claims.iss === 'string' && this.issuer !== '' && claims.iss !== this.issuer) {
      throw new Error(`invalid issuer: got ${goQuote(claims.iss)}, expected ${goQuote(this.issuer)}`);
    }
    if (this.audience !== '') {
      const aud = claims.aud;
      if (typeof aud === 'string') {
        if (aud !== this.audience) throw new Error(`invalid audience: got ${goQuote(aud)}, expected ${goQuote(this.audience)}`);
      } else if (Array.isArray(aud)) {
        if (!aud.some((v) => v === this.audience)) throw new Error(`audience ${goQuote(this.audience)} not found in token`);
      } else {
        throw new Error('missing or invalid audience claim');
      }
    }
    return claims;
  }

  private async getPublicKey(kid: string): Promise<KeyObject> {
    const cached = this.jwksCache.get(kid);
    if (cached && Date.now() < this.cacheExpiry) return cached;
    await this.refreshJwks();
    const key = this.jwksCache.get(kid);
    if (!key) throw new Error(`key not found: ${kid}`);
    return key;
  }

  private async refreshJwks(): Promise<void> {
    let resp: Response;
    try {
      resp = await fetch(this.jwksURL, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    } catch (err) {
      throw new Error(`fetch JWKS: ${(err as Error).message}`, { cause: err });
    }
    if (resp.status !== 200) throw new Error(`JWKS endpoint returned ${resp.status}`);
    let body: string;
    try {
      body = await resp.text();
    } catch (err) {
      throw new Error(`read JWKS: ${(err as Error).message}`, { cause: err });
    }
    let jwks: { keys?: { kid?: string; kty?: string; n?: string; e?: string }[] };
    try {
      jwks = goUnmarshal(body) as typeof jwks;
    } catch (err) {
      throw new Error(`parse JWKS: ${(err as Error).message}`, { cause: err });
    }
    const cache = new Map<string, KeyObject>();
    for (const key of jwks?.keys ?? []) {
      if (key.kty !== 'RSA' || typeof key.n !== 'string' || typeof key.e !== 'string') continue;
      try {
        base64UrlDecode(key.n);
        base64UrlDecode(key.e);
        cache.set(key.kid ?? '', createPublicKey({ key: { kty: 'RSA', n: key.n, e: key.e }, format: 'jwk' }));
      } catch {
        continue;
      }
    }
    this.jwksCache = cache;
    this.cacheExpiry = Date.now() + this.cacheTtlMs;
  }
}

/** Tries each authenticator in order and returns the last error when none accepts (Go: CompositeAuthenticator). */
export class CompositeAuthenticator implements Authenticator {
  private readonly authenticators: Authenticator[];

  constructor(...auths: Authenticator[]) {
    this.authenticators = auths;
  }

  async authenticate(req: IncomingMessage): Promise<Tenant | undefined> {
    let lastErr: Error | undefined;
    for (const auth of this.authenticators) {
      try {
        return await auth.authenticate(req);
      } catch (err) {
        lastErr = err as Error;
      }
    }
    // Go returns (nil, nil) for an empty list, which the middleware then treats as success with a nil tenant.
    if (!lastErr) return undefined;
    throw lastErr;
  }
}
