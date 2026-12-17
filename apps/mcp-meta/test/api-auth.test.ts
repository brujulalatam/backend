// Port of internal/api/{auth_security_test.go, jwt_auth_test.go}: API-key auth, rate limits and scope through the real
// Nest app, and Keycloak JWT validation against a local JWKS server.
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { KeyAuthenticator, TokenBucketLimiter, type Tenant } from '@/api/auth';
import { sanitizeLlmKey } from '@/api/go-chain.middleware';
import { CompositeAuthenticator, JwtAuthenticator } from '@/api/jwt-auth';
import { mockRegistry, mockRouter, newCore, request, startApi, type ApiHandle } from '@test/helpers/proc-api';

const handles: ApiHandle[] = [];
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const h of handles.splice(0)) await h.close();
  for (const fn of cleanups.splice(0)) await fn();
});

/** A bare request carrying only headers, for calling authenticators directly (Go: httptest.NewRequest). */
function fakeRequest(headers: Record<string, string> = {}): IncomingMessage {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return { headers: lower } as unknown as IncomingMessage;
}

/** Go's newTestServerWithAuth: free and paid keys, 2 req/s with a burst of 3. */
async function newTestServerWithAuth(cfg: { trustProxy?: boolean } = {}): Promise<{ h: ApiHandle; auth: KeyAuthenticator }> {
  const auth = new KeyAuthenticator('X-API-Key');
  auth.registerKey('free-key-001', { id: 'free-user', name: 'Free User', tier: 'free', createdAt: new Date() });
  auth.registerKey('paid-key-001', { id: 'paid-user', name: 'Paid User', tier: 'paid', createdAt: new Date() });
  const limiter = new TokenBucketLimiter(2, 3);
  cleanups.push(() => limiter.stop());
  const h = await startApi(newCore(mockRegistry(), mockRouter(), { authenticator: auth, rateLimiter: limiter, ...cfg }));
  handles.push(h);
  return { h, auth };
}

function doRequest(h: ApiHandle, method: string, path: string, apiKey = '', body = ''): ReturnType<typeof request> {
  const headers: Record<string, string> = {};
  if (body !== '') headers['Content-Type'] = 'application/json';
  if (apiKey !== '') headers['X-API-Key'] = apiKey;
  return request(h.url + path, { method, headers, body: body === '' ? undefined : body });
}

/** Sends raw request bytes (header values fetch refuses to send) and returns the status code. */
function rawStatus(url: string, raw: string): Promise<number> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = connect(Number(port), hostname, () => sock.write(raw));
    let data = '';
    sock.on('data', (c: Buffer) => {
      data += c.toString();
      const m = /^HTTP\/1\.1 (\d{3})/.exec(data);
      if (m) {
        sock.destroy();
        resolve(Number(m[1]));
      }
    });
    sock.on('error', reject);
  });
}

describe('API-key auth and limits', () => {
  it('rejects a missing key (TestAuth_NoKey_Returns401)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await doRequest(h, 'GET', '/v1/tools');
    expect(resp.status).toBe(401);
    expect(resp.body).toBe('{"error":"unauthorized: missing API key"}\n');
  });

  it('rejects an invalid key (TestAuth_InvalidKey_Returns401)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await doRequest(h, 'GET', '/v1/tools', 'invalid-key-xyz');
    expect(resp.status).toBe(401);
    expect(resp.body).toBe('{"error":"unauthorized: invalid API key"}\n');
  });

  it('rate limits after the burst (TestAuth_RateLimit_Returns429)', async () => {
    const { h } = await newTestServerWithAuth();
    for (let i = 0; i < 3; i++) expect((await doRequest(h, 'GET', '/v1/tools', 'free-key-001')).status).toBe(200);
    const resp = await doRequest(h, 'GET', '/v1/tools', 'free-key-001');
    expect(resp.status).toBe(429);
    expect(resp.body).toBe('{"error":"rate limit exceeded"}\n');
    expect(resp.headers.get('retry-after')).toBe('0');
  });

  it('ignores a key in the query string (TestAuth_KeyInQueryParam_Rejected)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await request(h.url + '/v1/tools?api_key=free-key-001');
    expect(resp.status).toBe(401);
    expect(resp.body).toBe('{"error":"unauthorized: missing API key"}\n');
  });

  it('accepts the key as a Bearer token (TestAuth_BearerToken_Works)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await request(h.url + '/v1/tools', { headers: { Authorization: 'Bearer free-key-001' } });
    expect(resp.status).toBe(200);
  });

  it('fails every wrong key alike (TestAuth_TimingSafe_UsesConstantTimeCompare)', async () => {
    const auth = new KeyAuthenticator('X-API-Key');
    auth.registerKey('real-key-12345', { id: 'test' } as Tenant);
    await expect(auth.authenticate(fakeRequest({ 'X-API-Key': 'real-key-00000' }))).rejects.toThrow('invalid API key');
    await expect(auth.authenticate(fakeRequest({ 'X-API-Key': 'xxxx-xxx-xxxxx' }))).rejects.toThrow('invalid API key');
  });

  it('survives header injection in X-LLM-Key (TestAuth_HeaderInjection_Sanitized)', async () => {
    const { h } = await newTestServerWithAuth();
    // On the wire the CRLF splits the value into a second header; the request must still be served.
    const status = await rawStatus(h.url, 'GET /v1/tools HTTP/1.1\r\nHost: x\r\nX-API-Key: free-key-001\r\nX-LLM-Key: sk-bad\r\nX-Injected: true\r\nConnection: close\r\n\r\n');
    expect(status).toBe(200);
    // Go's handler saw the raw value (httptest skips the wire); the sanitizer drops the control characters.
    expect(sanitizeLlmKey('sk-bad\r\nX-Injected: true')).toBe('sk-badX-Injected: true');
    expect(sanitizeLlmKey('\u0000\u001f\u007f')).toBe('');
  });

  it('rejects a revoked key (TestAuth_RevokedKey_Returns401)', async () => {
    const { h, auth } = await newTestServerWithAuth();
    expect((await doRequest(h, 'GET', '/v1/tools', 'free-key-001')).status).toBe(200);
    auth.revokeKey('free-key-001');
    expect((await doRequest(h, 'GET', '/v1/tools', 'free-key-001')).status).toBe(401);
  });

  it('keeps public endpoints open (TestAuth_PublicEndpoints_NoKeyRequired)', async () => {
    const { h } = await newTestServerWithAuth();
    for (const path of ['/health', '/ready', '/.well-known/agent-card.json']) {
      expect((await doRequest(h, 'GET', path)).status, path).not.toBe(401);
    }
  });

  it('answers a CORS preflight without a key (TestAuth_CORSPreflight_NoKeyRequired)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await request(h.url + '/v1/tools', { method: 'OPTIONS', headers: { Origin: 'http://localhost:3002', 'Access-Control-Request-Method': 'POST' } });
    expect(resp.status).toBe(204);
    expect(resp.body).toBe('');
  });

  it('serves /metrics to localhost only (TestAuth_MetricsEndpoint_Protected)', async () => {
    // Go's httptest client is 192.0.2.1 and only logs the outcome; over real HTTP the client is 127.0.0.1.
    const { h } = await newTestServerWithAuth({ trustProxy: true });
    expect((await doRequest(h, 'GET', '/metrics')).status).toBe(200);
    const remote = await request(h.url + '/metrics', { headers: { 'X-Real-IP': '203.0.113.9' } });
    expect(remote.status).toBe(403);
    expect(remote.body).toBe('{"error":"metrics only available from localhost"}\n');
  });

  it('forbids deploys on the free tier (TestAuth_FreeTier_CannotDeploy)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await doRequest(h, 'POST', '/v1/marketplace/deploy', 'free-key-001', '{"manifest": "test"}');
    expect(resp.status).toBe(403);
    expect(resp.body).toBe('{"error":"deploy requires a paid API key"}\n');
  });

  it('lets the paid tier reach deploy (TestAuth_PaidTier_CanDeploy)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await doRequest(h, 'POST', '/v1/marketplace/deploy', 'paid-key-001', '{"manifest": "test"}');
    expect(resp.status).not.toBe(403);
    expect(resp.status).toBe(503);
    expect(resp.body).toBe('{"error":"marketplace not configured"}\n');
  });

  it('echoes the correlation ID (TestAuth_CorrelationID_Propagates)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await request(h.url + '/v1/tools', { headers: { 'X-API-Key': 'free-key-001', 'X-Request-ID': 'auth-corr-test-123' } });
    expect(resp.headers.get('x-request-id')).toBe('auth-corr-test-123');
  });

  it('completes the chain for an authenticated execute (TestAuth_TenantInContext)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await doRequest(h, 'POST', '/v1/execute', 'paid-key-001', '{"tool":"test","arguments":{}}');
    expect(resp.status).toBe(200);
    const body = JSON.parse(resp.body) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['durationMs', 'requestId']);
    expect(body.requestId).toBe(resp.headers.get('x-request-id'));
  });

  it('handles concurrent requests with one key (TestAuth_ConcurrentRequests_SameKey)', async () => {
    const { h } = await newTestServerWithAuth();
    const codes = await Promise.all(Array.from({ length: 10 }, () => doRequest(h, 'GET', '/health', 'free-key-001').then((r) => r.status)));
    expect(codes).toEqual(Array(10).fill(200));
  });

  it('never accepts an empty key (TestAuth_EmptyString_NotValid)', async () => {
    const auth = new KeyAuthenticator('X-API-Key');
    auth.registerKey('', { id: 'should-not-exist' } as Tenant);
    await expect(auth.authenticate(fakeRequest({ 'X-API-Key': '' }))).rejects.toThrow('missing API key');
  });

  it('rejects a very long key (TestAuth_VeryLongKey_DoesNotCrash)', async () => {
    const { h } = await newTestServerWithAuth();
    const resp = await doRequest(h, 'GET', '/v1/tools', 'a'.repeat(10000));
    expect(resp.status).toBe(401);
  });

  it('blocks an IP after five failed authentications', async () => {
    const { h } = await newTestServerWithAuth();
    for (let i = 0; i < 5; i++) expect((await doRequest(h, 'GET', '/v1/tools', 'bad-key')).status).toBe(401);
    const resp = await doRequest(h, 'GET', '/v1/tools', 'free-key-001');
    expect(resp.status).toBe(429);
    expect(resp.headers.get('retry-after')).toBe('900');
    expect(resp.body).toBe('{"error":"too many failed auth attempts"}\n');
  });
});

interface Jwks {
  url: string;
  key: KeyObject;
  hits: () => number;
}

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

/** Go's signJWT: RS256 over header.payload with the given kid. */
function signJwt(key: KeyObject, kid: string, claims: Record<string, unknown>, alg = 'RS256'): string {
  const header = b64url(JSON.stringify({ kid, alg, typ: 'JWT' }));
  const payload = b64url(JSON.stringify(claims));
  const signed = `${header}.${payload}`;
  return `${signed}.${b64url(sign('sha256', Buffer.from(signed), key))}`;
}

/** Go's startMockJWKS, served at the Keycloak realm paths for realm "test". */
async function startMockJwks(kid: string, options: { status?: number; issuer?: string } = {}): Promise<Jwks> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
  let hits = 0;
  const server: Server = createServer((req, res) => {
    if (req.url === '/realms/test/protocol/openid-connect/certs') {
      hits++;
      res.statusCode = options.status ?? 200;
      res.end(JSON.stringify({ keys: [{ kid, kty: 'RSA', alg: 'RS256', n: jwk.n, e: jwk.e }] }));
    } else if (req.url === '/realms/test/.well-known/openid-configuration' && options.issuer) {
      res.end(JSON.stringify({ issuer: options.issuer }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key: privateKey, hits: () => hits };
}

function jwtAuth(jwks: Jwks | undefined, issuer: string, audience = ''): JwtAuthenticator {
  const auth = new JwtAuthenticator(jwks?.url ?? 'http://127.0.0.1:1', 'test', audience);
  auth.issuer = issuer;
  return auth;
}

const hour = () => Math.trunc(Date.now() / 1000) + 3600;

describe('JWT auth', () => {
  it('accepts a valid token and maps the claims (TestJWT_ValidToken)', async () => {
    const jwks = await startMockJwks('test-key-1');
    const auth = jwtAuth(jwks, 'http://keycloak.test/realms/test', 'mcp-meta');
    const token = signJwt(jwks.key, 'test-key-1', {
      sub: 'user-123',
      preferred_username: 'testuser',
      email: 'test@example.com',
      iss: 'http://keycloak.test/realms/test',
      aud: 'mcp-meta',
      exp: hour(),
      realm_access: { roles: ['user', 'paid'] },
    });
    const tenant = await auth.authenticate(fakeRequest({ Authorization: `Bearer ${token}` }));
    expect(tenant).toMatchObject({ id: 'user-123', name: 'testuser', tier: 'paid', metadata: { email: 'test@example.com', roles: 'user,paid' } });
    // A second token reuses the cached JWKS.
    await auth.authenticate(fakeRequest({ Authorization: `Bearer ${token}` }));
    expect(jwks.hits()).toBe(1);
  });

  it('rejects an expired token (TestJWT_ExpiredToken)', async () => {
    const jwks = await startMockJwks('test-key-1');
    const auth = jwtAuth(jwks, '');
    const token = signJwt(jwks.key, 'test-key-1', { sub: 'user-123', exp: Math.trunc(Date.now() / 1000) - 3600 });
    await expect(auth.authenticate(fakeRequest({ Authorization: `Bearer ${token}` }))).rejects.toThrow('invalid token: token expired');
  });

  it('rejects the wrong issuer (TestJWT_WrongIssuer)', async () => {
    const jwks = await startMockJwks('test-key-1');
    const auth = jwtAuth(jwks, 'http://keycloak.test/realms/correct');
    const token = signJwt(jwks.key, 'test-key-1', { sub: 'user-123', iss: 'http://keycloak.test/realms/wrong', exp: hour() });
    await expect(auth.authenticate(fakeRequest({ Authorization: `Bearer ${token}` }))).rejects.toThrow(
      'invalid token: invalid issuer: got "http://keycloak.test/realms/wrong", expected "http://keycloak.test/realms/correct"',
    );
  });

  it('rejects a tampered token (TestJWT_TamperedToken)', async () => {
    const jwks = await startMockJwks('test-key-1');
    const auth = jwtAuth(jwks, '');
    const token = signJwt(jwks.key, 'test-key-1', { sub: 'user-123', exp: hour() });
    const half = Math.trunc(token.length / 2);
    const tampered = token.slice(0, half) + 'TAMPERED' + token.slice(half);
    await expect(auth.authenticate(fakeRequest({ Authorization: `Bearer ${tampered}` }))).rejects.toThrow(
      'invalid token: signature verification failed: crypto/rsa: verification error',
    );
  });

  it('requires a Bearer token (TestJWT_MissingBearerToken)', async () => {
    await expect(jwtAuth(undefined, '').authenticate(fakeRequest())).rejects.toThrow('missing Bearer token');
    await expect(jwtAuth(undefined, '').authenticate(fakeRequest({ Authorization: 'Bearer ' }))).rejects.toThrow('empty Bearer token');
  });

  it('rejects a malformed token (TestJWT_MalformedToken)', async () => {
    await expect(jwtAuth(undefined, '').authenticate(fakeRequest({ Authorization: 'Bearer not.a.valid.jwt.token' }))).rejects.toThrow(
      'invalid token: malformed JWT: expected 3 parts',
    );
  });

  it('defaults to the free tier (TestJWT_FreeTierByDefault)', async () => {
    const jwks = await startMockJwks('test-key-1');
    const token = signJwt(jwks.key, 'test-key-1', { sub: 'user-456', exp: hour(), realm_access: { roles: ['user'] } });
    const tenant = await jwtAuth(jwks, '').authenticate(fakeRequest({ Authorization: `Bearer ${token}` }));
    expect(tenant.tier).toBe('free');
    expect(tenant.metadata).toEqual({ roles: 'user' });
  });

  it('checks the audience and the signing key', async () => {
    const jwks = await startMockJwks('test-key-1');
    const auth = jwtAuth(jwks, '', 'mcp-meta');
    const bearer = (claims: Record<string, unknown>, kid = 'test-key-1') => fakeRequest({ Authorization: `Bearer ${signJwt(jwks.key, kid, { exp: hour(), ...claims })}` });
    await expect(auth.authenticate(bearer({ aud: ['account', 'mcp-meta'] }))).resolves.toMatchObject({ tier: 'free' });
    await expect(auth.authenticate(bearer({ aud: 'account' }))).rejects.toThrow('invalid token: invalid audience: got "account", expected "mcp-meta"');
    await expect(auth.authenticate(bearer({ aud: ['account'] }))).rejects.toThrow('invalid token: audience "mcp-meta" not found in token');
    await expect(auth.authenticate(bearer({}))).rejects.toThrow('invalid token: missing or invalid audience claim');
    await expect(auth.authenticate(bearer({ aud: 'mcp-meta' }, 'other-kid'))).rejects.toThrow('invalid token: get public key: key not found: other-kid');
    const hs = fakeRequest({ Authorization: `Bearer ${signJwt(jwks.key, 'test-key-1', { aud: 'mcp-meta' }, 'HS256')}` });
    await expect(auth.authenticate(hs)).rejects.toThrow('invalid token: unsupported algorithm: HS256');
  });

  it('reports a failing JWKS endpoint', async () => {
    const jwks = await startMockJwks('test-key-1', { status: 500 });
    const token = signJwt(jwks.key, 'test-key-1', { exp: hour() });
    await expect(jwtAuth(jwks, '').authenticate(fakeRequest({ Authorization: `Bearer ${token}` }))).rejects.toThrow(
      'invalid token: get public key: JWKS endpoint returned 500',
    );
  });

  it('adopts the issuer from OIDC discovery', async () => {
    const jwks = await startMockJwks('test-key-1', { issuer: 'https://auth.example.com/realms/test' });
    const auth = await JwtAuthenticator.create(jwks.url, 'test', '');
    expect(auth.jwksURL).toBe(`${jwks.url}/realms/test/protocol/openid-connect/certs`);
    expect(auth.issuer).toBe('https://auth.example.com/realms/test');
    const fallback = await JwtAuthenticator.create('http://127.0.0.1:1', 'test', '');
    expect(fallback.issuer).toBe('http://127.0.0.1:1/realms/test');
  });

  it('answers 401 with the JWT error through the HTTP chain', async () => {
    const jwks = await startMockJwks('test-key-1');
    const h = await startApi(newCore(mockRegistry(), mockRouter(), { authenticator: jwtAuth(jwks, '') }));
    handles.push(h);
    const expired = signJwt(jwks.key, 'test-key-1', { sub: 'u', exp: Math.trunc(Date.now() / 1000) - 10 });
    const resp = await request(h.url + '/v1/tools', { headers: { Authorization: `Bearer ${expired}` } });
    expect(resp.status).toBe(401);
    expect(resp.body).toBe('{"error":"unauthorized: invalid token: token expired"}\n');
    const ok = signJwt(jwks.key, 'test-key-1', { sub: 'u', exp: hour() });
    expect((await request(h.url + '/v1/tools', { headers: { Authorization: `Bearer ${ok}` } })).status).toBe(200);
  });
});

describe('CompositeAuthenticator', () => {
  it('falls through to the API key (TestCompositeAuth_FallsThrough)', async () => {
    const apiAuth = new KeyAuthenticator('X-API-Key');
    apiAuth.registerKey('test-key', { id: 'api-user', tier: 'paid' } as Tenant);
    const composite = new CompositeAuthenticator(apiAuth, jwtAuth(undefined, ''));
    const tenant = await composite.authenticate(fakeRequest({ 'X-API-Key': 'test-key' }));
    expect(tenant?.id).toBe('api-user');
  });

  it('fails with the last error when all fail (TestCompositeAuth_AllFail)', async () => {
    const composite = new CompositeAuthenticator(new KeyAuthenticator('X-API-Key'), jwtAuth(undefined, ''));
    await expect(composite.authenticate(fakeRequest())).rejects.toThrow('missing Bearer token');
  });
});
