import { afterEach, describe, expect, it } from 'vitest';
import { createMarketplaceApp, type Harness, json, postJson } from '@test/marketplace/support/app';

/**
 * Ports of test_security_hardening.py (headers), test_fdid_middleware.py,
 * test_endpoint_auth.py and test_debug_endpoints.py, plus the FastAPI error
 * shapes the router filter reproduces (unknown path, invalid JSON).
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('security headers', () => {
  it('are set on a normal response', async () => {
    h = await createMarketplaceApp();
    h.mockRegistry([]);
    const resp = await h.request('/api/registry');
    expect(resp.status).toBe(200);
    expect(resp.headers.get('x-content-type-options')).toBe('nosniff');
    expect(resp.headers.get('x-frame-options')).toBe('DENY');
    expect(resp.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(resp.headers.get('x-xss-protection')).toBe('1; mode=block');
  });

  it('are set on an unknown /api path too (the auth gate answers first, as in Starlette)', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/nonexistent-endpoint');
    expect(resp.status).toBe(401);
    expect(resp.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await resp.json()).toEqual({ detail: 'Authentication required. Connect your wallet.' });
  });

  it('answer an unknown path with credentials as FastAPI did', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/nonexistent-endpoint', { headers: { authorization: 'Bearer x' } });
    expect(resp.status).toBe(404);
    expect(resp.headers.get('x-frame-options')).toBe('DENY');
    expect(await resp.json()).toEqual({ detail: 'Not Found' });
  });
});

describe('invalid JSON bodies', () => {
  it('get a 422 json_invalid item', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/discover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"task": ',
    });
    expect(resp.status).toBe(422);
    const body = (await resp.json()) as { detail: Record<string, unknown>[] };
    expect(body.detail[0]).toMatchObject({ type: 'json_invalid', msg: 'JSON decode error', input: {} });
    expect(resp.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('Front Door origin gate', () => {
  const FDID = '11111111-2222-3333-4444-555555555555';

  it('lets everything through when AZURE_FDID is unset', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/discover', postJson({}));
    expect(resp.status).not.toBe(403);
  });

  it('rejects a missing or wrong header with 403', async () => {
    h = await createMarketplaceApp({ env: { AZURE_FDID: FDID } });
    const missing = await h.request('/api/discover', postJson({}));
    expect(missing.status).toBe(403);
    expect((await missing.text()).toLowerCase()).toContain('front door');
    const wrong = await h.request('/api/discover', postJson({}, { 'x-azure-fdid': 'wrong-guid' }));
    expect(wrong.status).toBe(403);
  });

  it('passes a matching header and non-/api paths', async () => {
    h = await createMarketplaceApp({ env: { AZURE_FDID: FDID } });
    const ok = await h.request('/api/discover', postJson({}, { 'x-azure-fdid': FDID }));
    expect(ok.status).not.toBe(403);
    expect((await h.request('/health')).status).toBe(200);
  });
});

describe('endpoints that need a wallet', () => {
  for (const path of ['/api/execute/some-task-id', '/api/execute-team/some-task-id', '/api/result/some-task-id', '/api/result-team/some-task-id']) {
    it(`${path} answers 401 without credentials`, async () => {
      h = await createMarketplaceApp();
      expect((await h.request(path)).status).toBe(401);
    });
  }
});

describe('debug endpoints', () => {
  it('are 404 on mainnet', async () => {
    h = await createMarketplaceApp({
      env: {
        STELLAR_NETWORK: 'public',
        STELLAR_RPC_URL: 'https://rpc.example',
        STELLAR_HORIZON_URL: 'https://horizon.stellar.org',
        TOOL_REGISTRY_CONTRACT_ID: 'CARJRAXMYOM7TNNCR2K4OVZTO6BYUTUIW5AB2ZHDSF5UZXBSWU7YZQBW',
        X402_ENABLED: 'false',
        X402_NETWORK: undefined,
        DEBUG_ENDPOINTS: 'true',
      },
    });
    expect((await h.request('/debug/mcp-meta')).status).toBe(404);
    expect((await h.request('/debug/stream-debate')).status).toBe(404);
  });

  it('are off unless turned on: they run agents for anyone', async () => {
    h = await createMarketplaceApp();
    expect((await h.request('/debug/mcp-meta')).status).toBe(404);
    expect((await h.request('/debug/stream-debate')).status).toBe(404);
    expect(h.chain.http.calls).toHaveLength(0);
  });

  it('reach the handler on testnet (mcp-meta down is reported, not raised)', async () => {
    h = await createMarketplaceApp({ env: { DEBUG_ENDPOINTS: 'true' } });
    const resp = await h.request('/debug/mcp-meta');
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.mcp_url).toBe('http://mcp.test');
    expect(String(body.health_error)).toContain('TypeError');
  });

  it('report mcp-meta health and the A2A ping when it is up', async () => {
    h = await createMarketplaceApp({ env: { DEBUG_ENDPOINTS: 'true' } });
    h.chain.http.on('GET', 'http://mcp.test/health', () => new Response('ok', { status: 200 }));
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => json({ jsonrpc: '2.0', id: 1, result: {} }));
    const body = (await (await h.request('/debug/mcp-meta')).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ health_status: 200, health_body: 'ok', a2a_status: 200 });
  });
});

describe('liveness', () => {
  it('GET /health', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/health');
    expect(await resp.json()).toEqual({ status: 'ok' });
  });
});
