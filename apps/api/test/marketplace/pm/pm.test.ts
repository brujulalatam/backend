import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createMarketplaceApp, type Harness, json, postJson } from '@test/marketplace/support/app';

/**
 * POST /api/pm, moved from the dashboard's Next.js route
 * (mcp-meta/web/app/api/pm/route.ts + lib/session.ts). No Python original:
 * these pin the Next.js behaviour, with the caller now being an approved
 * GitHub account (`Authorization: Bearer <code review session>`).
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function upstreamCalls(harness: Harness) {
  return harness.chain.http.calls.filter((c) => c.url.endsWith('/v1/execute'));
}

describe('POST /api/pm access', () => {
  it('asks for a GitHub sign-in without a session, and before reading the body', async () => {
    h = await createMarketplaceApp();
    for (const init of [
      postJson({ op: 'plan' }),
      postJson({ op: 'plan' }, { authorization: 'Bearer unknown' }),
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' },
    ]) {
      const resp = await h.request('/api/pm', init);
      expect(resp.status).toBe(401);
      expect(await resp.json()).toEqual({ error: 'entrá con GitHub para usar el PM', reason: 'no_session' });
    }
  });

  it('does not take a wallet session', async () => {
    h = await createMarketplaceApp();
    const wallet = h.bearer(Keypair.random().publicKey());
    expect((await h.request('/api/pm', postJson({ op: 'plan' }, { authorization: `Bearer ${wallet}` }))).status).toBe(401);
  });

  it('makes no plan for someone waiting or blocked', async () => {
    h = await createMarketplaceApp();
    for (const status of ['pending', 'blocked'] as const) {
      const resp = await h.request('/api/pm', postJson({ op: 'plan' }, { authorization: `Bearer ${h.access.signIn(7, status)}` }));
      expect(resp.status).toBe(403);
      expect(await resp.json()).toMatchObject({ reason: 'not-approved' });
    }
    expect(upstreamCalls(h)).toHaveLength(0);
  });
});

describe('POST /api/pm body and operation', () => {
  it('rejects a body that is not JSON', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/pm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${h.access.signIn(7)}` },
      body: '{not json',
    });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: 'el cuerpo no es JSON' });
  });

  it('rejects an empty body', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/pm', { method: 'POST', headers: { authorization: `Bearer ${h.access.signIn(7)}` } });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: 'el cuerpo no es JSON' });
  });

  it('rejects an unknown or missing operation', async () => {
    h = await createMarketplaceApp();
    const auth = { authorization: `Bearer ${h.access.signIn(7)}` };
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
      headers: { 'content-type': 'text/plain', authorization: `Bearer ${h.access.signIn(7)}` },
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
      postJson({ op: 'plan', params: { brief: 'Build a CRM' } }, { authorization: `Bearer ${h.access.signIn(7)}` }),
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
    await h.request('/api/pm', postJson({ op: 'plan' }, { authorization: `Bearer ${h.access.signIn(7)}` }));
    expect((upstreamCalls(h)[0]?.init.headers as Record<string, string>)['X-API-Key']).toBe('free-key');
    expect(JSON.parse(String(upstreamCalls(h)[0]?.init.body)).arguments).toEqual({});
    await h.close();

    h = await createMarketplaceApp();
    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => json({}));
    await h.request('/api/pm', postJson({ op: 'plan' }, { authorization: `Bearer ${h.access.signIn(7)}` }));
    expect(upstreamCalls(h)[0]?.init.headers).not.toHaveProperty('X-API-Key');
  });

  it("passes mcp-meta's own error words and status through", async () => {
    h = await createMarketplaceApp();
    const auth = { authorization: `Bearer ${h.access.signIn(7)}` };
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
    const auth = { authorization: `Bearer ${h.access.signIn(7)}` };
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

describe('POST /api/pm per-person rate limit', () => {
  it('allows PM_PLANS_PER_HOUR plans per person, then 429 with Retry-After', async () => {
    h = await createMarketplaceApp({ env: { PM_PLANS_PER_HOUR: '2' } });
    h.chain.http.on('POST', 'http://mcp.test/v1/execute', () => json({ ok: true }));
    const auth = { authorization: `Bearer ${h.access.signIn(7)}` };
    expect((await h.request('/api/pm', postJson({ op: 'plan' }, auth))).status).toBe(200);
    expect((await h.request('/api/pm', postJson({ op: 'revise' }, auth))).status).toBe(200);
    const limited = await h.request('/api/pm', postJson({ op: 'plan' }, auth));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('3600');
    expect(await limited.json()).toEqual({
      error: 'llegaste al límite de 2 planes por hora. Probá de nuevo en 60 minutos.',
      retry_after_seconds: 3600,
    });

    // Another person has its own window.
    const other = { authorization: `Bearer ${h.access.signIn(8)}` };
    expect((await h.request('/api/pm', postJson({ op: 'plan' }, other))).status).toBe(200);
  });

  it('counts a call whose body is then rejected, as the Next.js route did', async () => {
    h = await createMarketplaceApp({ env: { PM_PLANS_PER_HOUR: '1' } });
    const auth = { authorization: `Bearer ${h.access.signIn(7)}` };
    expect((await h.request('/api/pm', postJson({ op: 'nope' }, auth))).status).toBe(400);
    expect((await h.request('/api/pm', postJson({ op: 'plan' }, auth))).status).toBe(429);
  });
});
