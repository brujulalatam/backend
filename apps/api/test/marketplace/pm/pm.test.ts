import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_TOKENS, type SessionTokens } from '@/marketplace/auth/session-tokens';
import { verifySession } from '@/marketplace/pm/pm.service';
import { createMarketplaceApp, type Harness, json, postJson } from '@test/marketplace/support/app';

/**
 * POST /api/pm, moved from the dashboard's Next.js route
 * (mcp-meta/web/app/api/pm/route.ts + lib/session.ts). No Python original:
 * these pin the Next.js behaviour, with the session JWT now read from
 * `Authorization: Bearer`.
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const wallet = Keypair.random().publicKey();

function upstreamCalls(harness: Harness) {
  return harness.chain.http.calls.filter((c) => c.url.endsWith('/v1/execute'));
}

describe('POST /api/pm session check', () => {
  it('asks for an account without a token', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/pm', postJson({ op: 'plan' }));
    expect(resp.status).toBe(401);
    expect(await resp.json()).toEqual({ error: 'necesitás una cuenta para usar el PM', reason: 'no_session' });
  });

  it('says the session expired for an expired token', async () => {
    h = await createMarketplaceApp();
    const expired = h.app.get<SessionTokens>(SESSION_TOKENS).issue(wallet, -10).token;
    const resp = await h.request('/api/pm', postJson({ op: 'plan' }, { authorization: `Bearer ${expired}` }));
    expect(resp.status).toBe(401);
    expect(await resp.json()).toEqual({ error: 'tu sesión venció — volvé a entrar', reason: 'expired' });
  });

  it('rejects a forged signature', async () => {
    h = await createMarketplaceApp();
    const [header, payload] = h.bearer(wallet).split('.');
    const forged = `${header}.${payload}.${Buffer.alloc(32, 1).toString('base64url')}`;
    const resp = await h.request('/api/pm', postJson({ op: 'plan' }, { authorization: `Bearer ${forged}` }));
    expect(resp.status).toBe(401);
    expect(((await resp.json()) as { reason: string }).reason).toBe('bad_signature');
  });

  it('answers 500 when the server has no usable secret', async () => {
    h = await createMarketplaceApp();
    const token = h.bearer(wallet);
    vi.stubEnv('SESSION_TOKEN_SECRET', 'too-short');
    const resp = await h.request('/api/pm', postJson({ op: 'plan' }, { authorization: `Bearer ${token}` }));
    expect(resp.status).toBe(500);
    expect(await resp.json()).toEqual({ error: 'la sesión no está configurada en el servidor' });
  });

  it('checks the session before reading the body', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/pm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(resp.status).toBe(401);
  });

  it('verifySession reports malformed and missing-subject tokens', () => {
    vi.stubEnv('SESSION_TOKEN_SECRET', 'x'.repeat(40));
    expect(verifySession('a.b')).toEqual({ ok: false, reason: 'malformed' });
    expect(verifySession(undefined)).toEqual({ ok: false, reason: 'no_session' });
    vi.unstubAllEnvs();
  });

  it('verifySession refuses a refresh token: it renews a session, it is none', async () => {
    h = await createMarketplaceApp();
    const session = h.app.get<SessionTokens>(SESSION_TOKENS).startSession(wallet);
    const refused = await h.request('/api/pm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session.refreshToken}` },
      body: JSON.stringify({ op: 'plan' }),
    });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ reason: 'bad_signature' });
  });
});

describe('POST /api/pm body and operation', () => {
  it('rejects a body that is not JSON', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/pm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${h.bearer(wallet)}` },
      body: '{not json',
    });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: 'el cuerpo no es JSON' });
  });

  it('rejects an empty body', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/pm', { method: 'POST', headers: { authorization: `Bearer ${h.bearer(wallet)}` } });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: 'el cuerpo no es JSON' });
  });

  it('rejects an unknown or missing operation', async () => {
    h = await createMarketplaceApp();
    const auth = { authorization: `Bearer ${h.bearer(wallet)}` };
    const unknown = await h.request('/api/pm', postJson({ op: 'delete-everything' }, auth));
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: 'operación desconocida: delete-everything' });
    const missing = await h.request('/api/pm', postJson({}, auth));
    expect(await missing.json()).toEqual({ error: 'operación desconocida: (ninguna)' });
    expect(upstreamCalls(h)).toHaveLength(0);
  });

  it('reads a JSON body sent with another content type, as request.json() did', async () => {
    h = await createMarketplaceApp();
    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => json({ result: { plan: [] } }));
    const resp = await h.request('/api/pm', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', authorization: `Bearer ${h.bearer(wallet)}` },
      body: JSON.stringify({ op: 'revise', params: { brief: 'x' } }),
    });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ result: { plan: [] } });
  });
});

describe('POST /api/pm upstream call', () => {
  it('calls /v1/execute with the paid key and returns the payload as it is', async () => {
    h = await createMarketplaceApp({
      env: { MCP_META_URL: 'http://mcp.test/', AUTH_PAID_KEY: 'paid-key', AUTH_FREE_KEY: 'free-key' },
    });
    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => json({ result: { plan: ['a'] }, error: null }));
    const resp = await h.request(
      '/api/pm',
      postJson({ op: 'plan', params: { brief: 'Build a CRM' } }, { authorization: `Bearer ${h.bearer(wallet)}` }),
    );
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ result: { plan: ['a'] }, error: null });
    const [call] = upstreamCalls(h);
    expect(call?.url).toBe('http://mcp.test/v1/execute');
    const headers = call?.init.headers as Record<string, string>;
    expect(headers['X-API-Key']).toBe('paid-key');
    expect(JSON.parse(String(call?.init.body))).toEqual({
      tool: 'pm-planner.plan',
      arguments: { brief: 'Build a CRM' },
      timeout: 280,
    });
  });

  it('falls back to the free key, and to no key at all', async () => {
    h = await createMarketplaceApp({ env: { AUTH_FREE_KEY: 'free-key' } });
    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => json({}));
    await h.request('/api/pm', postJson({ op: 'plan' }, { authorization: `Bearer ${h.bearer(wallet)}` }));
    expect((upstreamCalls(h)[0]?.init.headers as Record<string, string>)['X-API-Key']).toBe('free-key');
    expect(JSON.parse(String(upstreamCalls(h)[0]?.init.body)).arguments).toEqual({});
    await h.close();

    h = await createMarketplaceApp();
    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => json({}));
    await h.request('/api/pm', postJson({ op: 'plan' }, { authorization: `Bearer ${h.bearer(wallet)}` }));
    expect(upstreamCalls(h)[0]?.init.headers).not.toHaveProperty('X-API-Key');
  });

  it("passes mcp-meta's own error words and status through", async () => {
    h = await createMarketplaceApp();
    const auth = { authorization: `Bearer ${h.bearer(wallet)}` };
    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => json({ error: 'invalid API key' }, 401));
    const unauthorized = await h.request('/api/pm', postJson({ op: 'plan' }, auth));
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ error: 'invalid API key' });

    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => new Response('down', { status: 503 }));
    const down = await h.request('/api/pm', postJson({ op: 'plan' }, auth));
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: 'mcp-meta respondió 503' });
  });

  it('answers 502 when mcp-meta is unreachable and 504 when the wait is cancelled', async () => {
    h = await createMarketplaceApp();
    const auth = { authorization: `Bearer ${h.bearer(wallet)}` };
    const unreachable = await h.request('/api/pm', postJson({ op: 'plan' }, auth));
    expect(unreachable.status).toBe(502);
    expect(((await unreachable.json()) as { error: string }).error).toMatch(/^no se pudo hablar con mcp-meta: fetch failed/);

    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => {
      throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    });
    const aborted = await h.request('/api/pm', postJson({ op: 'plan' }, auth));
    expect(aborted.status).toBe(504);
    expect(await aborted.json()).toEqual({
      error: 'el agente tardó más de 300 segundos y se canceló la espera',
    });
  });
});

describe('POST /api/pm per-wallet rate limit', () => {
  it('allows PM_PLANS_PER_HOUR plans per wallet, then 429 with Retry-After', async () => {
    h = await createMarketplaceApp({ env: { PM_PLANS_PER_HOUR: '2' } });
    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => json({ ok: true }));
    const auth = { authorization: `Bearer ${h.bearer(wallet)}` };
    expect((await h.request('/api/pm', postJson({ op: 'plan' }, auth))).status).toBe(200);
    expect((await h.request('/api/pm', postJson({ op: 'revise' }, auth))).status).toBe(200);
    const limited = await h.request('/api/pm', postJson({ op: 'plan' }, auth));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('3600');
    expect(await limited.json()).toEqual({
      error: 'llegaste al límite de 2 planes por hora. Probá de nuevo en 60 minutos.',
      retry_after_seconds: 3600,
    });

    // Another wallet has its own window.
    const other = { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` };
    expect((await h.request('/api/pm', postJson({ op: 'plan' }, other))).status).toBe(200);
  });

  it('counts a call whose body is then rejected, as the Next.js route did', async () => {
    h = await createMarketplaceApp({ env: { PM_PLANS_PER_HOUR: '1' } });
    const auth = { authorization: `Bearer ${h.bearer(wallet)}` };
    expect((await h.request('/api/pm', postJson({ op: 'nope' }, auth))).status).toBe(400);
    expect((await h.request('/api/pm', postJson({ op: 'plan' }, auth))).status).toBe(429);
  });
});
