// Port of internal/api/server_test.go: the real Nest app on an ephemeral port, driven with fetch.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentIndex } from '@/a2a/agent-index';
import { A2AHandler } from '@/a2a/handler';
import { MemoryTaskStore, defaultTaskStoreConfig } from '@/a2a/taskstore';
import { TaskState } from '@/a2a/types';
import { KeyAuthenticator, TokenBucketLimiter, type Tenant } from '@/api/auth';
import { validateNoPathTraversal } from '@/api/controllers/marketplace.controller';
import { discardLogger } from '@/common/logger';
import { CodeMethodNotFound, JsonRpcError } from '@/jsonrpc/jsonrpc';
import type { ToolInfo } from '@/registry/registry';
import { podSpec } from '@test/helpers/proc-pods';
import { CaptureStream, mockRegistry, mockRouter, newCore, request, startApi, type ApiHandle } from '@test/helpers/proc-api';

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const handles: ApiHandle[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const h of handles.splice(0)) await h.close();
  for (const fn of cleanups.splice(0)) fn();
});

function testAuth(): KeyAuthenticator {
  const auth = new KeyAuthenticator('X-API-Key');
  auth.registerKey('test-key', { id: 'test', name: 'Test', tier: 'paid' });
  return auth;
}

async function serve(core: ReturnType<typeof newCore>): Promise<ApiHandle> {
  const h = await startApi(core);
  handles.push(h);
  return h;
}

/** Go's testRequest: the X-API-Key header is always set. */
function keyed(h: ApiHandle, method: string, path: string, body?: string, key = 'test-key'): ReturnType<typeof request> {
  const headers: Record<string, string> = { 'X-API-Key': key };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return request(h.url + path, { method, headers, body });
}

function tools(...list: [string, string, unknown?][]): ToolInfo[] {
  return list.map(([name, description, inputSchema]) => ({ name, description, inputSchema }));
}

describe('API server', () => {
  it('answers /health (TestServer_Health)', async () => {
    const h = await serve(newCore(mockRegistry(), mockRouter()));
    const resp = await request(h.url + '/health');
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toBe('application/json');
    const body = JSON.parse(resp.body) as Record<string, string>;
    expect(Object.keys(body)).toEqual(['status', 'time']);
    expect(body.status).toBe('ok');
    expect(body.time).toMatch(RFC3339);
    expect(resp.body.endsWith('}\n')).toBe(true);
  });

  it('is ready with tools (TestServer_Ready)', async () => {
    const h = await serve(newCore(mockRegistry(tools(['test-tool', 'A test tool'])), mockRouter()));
    const resp = await request(h.url + '/ready');
    expect(resp.status).toBe(200);
    expect(resp.body).toBe('{"status":"ready","tool_count":1}\n');
  });

  it('is not ready without tools (TestServer_Ready_NoTools)', async () => {
    const h = await serve(newCore(mockRegistry([]), mockRouter()));
    const resp = await request(h.url + '/ready');
    expect(resp.status).toBe(503);
    expect(resp.body).toBe('{"error":"no tools loaded"}\n');
  });

  it('lists tools (TestServer_ListTools)', async () => {
    const h = await serve(newCore(mockRegistry(tools(['acme/tool1', 'First tool'], ['acme/tool2', 'Second tool'], ['other/tool3', 'Third tool'])), mockRouter(), { authenticator: testAuth() }));
    const resp = await keyed(h, 'GET', '/v1/tools');
    expect(resp.status).toBe(200);
    expect(resp.headers.get('cache-control')).toBe('no-store');
    expect(resp.body).toBe(
      '{"tools":[' +
        '{"namespace":"acme","name":"tool1","slug":"acme/tool1","description":"First tool"},' +
        '{"namespace":"acme","name":"tool2","slug":"acme/tool2","description":"Second tool"},' +
        '{"namespace":"other","name":"tool3","slug":"other/tool3","description":"Third tool"}' +
        '],"totalCount":3}\n',
    );
  });

  it('filters tools by query (TestServer_ListTools_WithQuery)', async () => {
    const h = await serve(newCore(mockRegistry(tools(['acme/search', 'Search tool'], ['acme/other', 'Other tool'])), mockRouter(), { authenticator: testAuth() }));
    const resp = await keyed(h, 'GET', '/v1/tools?q=search');
    expect(resp.status).toBe(200);
    expect(JSON.parse(resp.body)).toEqual({ tools: [{ namespace: 'acme', name: 'search', slug: 'acme/search', description: 'Search tool' }], totalCount: 1 });
  });

  it('filters tools by namespace (TestServer_ListTools_ByNamespace)', async () => {
    const h = await serve(newCore(mockRegistry(tools(['acme/tool1', 'First tool'], ['other/tool2', 'Second tool'])), mockRouter(), { authenticator: testAuth() }));
    const resp = await keyed(h, 'GET', '/v1/tools?namespace=acme');
    expect(resp.status).toBe(200);
    expect(JSON.parse(resp.body).totalCount).toBe(1);
  });

  it('gets one tool (TestServer_GetTool)', async () => {
    const h = await serve(newCore(mockRegistry(tools(['acme/hello', 'Hello tool', { type: 'object' }])), mockRouter(), { authenticator: testAuth() }));
    const resp = await keyed(h, 'GET', '/v1/tools/acme/hello');
    expect(resp.status).toBe(200);
    expect(resp.body).toBe('{"namespace":"acme","name":"acme/hello","slug":"acme/hello","description":"Hello tool","inputSchema":{"type":"object"}}\n');
  });

  it('answers 404 for an unknown tool (TestServer_GetTool_NotFound)', async () => {
    const h = await serve(newCore(mockRegistry([]), mockRouter(), { authenticator: testAuth() }));
    const resp = await keyed(h, 'GET', '/v1/tools/acme/notfound');
    expect(resp.status).toBe(404);
    expect(resp.body).toBe('{"error":"tool not found: acme/notfound"}\n');
  });

  it('executes a tool (TestServer_Execute)', async () => {
    const rtr = mockRouter({ message: 'Hello, World!' });
    const h = await serve(newCore(mockRegistry(tools(['test/hello', 'Hello'])), rtr, { authenticator: testAuth() }));
    const resp = await keyed(h, 'POST', '/v1/execute', '{"tool":"test/hello","arguments":{"name":"World"}}');
    expect(resp.status).toBe(200);
    const body = JSON.parse(resp.body) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['result', 'durationMs', 'requestId']);
    expect(body.result).toEqual({ message: 'Hello, World!' });
    expect(body.durationMs).toBeGreaterThanOrEqual(0);
    expect(body.requestId).toBe(resp.headers.get('x-request-id'));
    expect(body.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(rtr.calls).toEqual(['test/hello']);
  });

  it('reports a tool error in the body (TestServer_Execute_Error)', async () => {
    const rtr = mockRouter(undefined, new JsonRpcError(CodeMethodNotFound, 'tool not found'));
    const h = await serve(newCore(mockRegistry(), rtr, { authenticator: testAuth() }));
    const resp = await keyed(h, 'POST', '/v1/execute', '{"tool":"unknown/tool"}');
    expect(resp.status).toBe(200);
    const body = JSON.parse(resp.body) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['error', 'durationMs', 'requestId']);
    expect(body.error).toBe('tool not found');
    // A slash name is retried in its dotted form.
    expect(rtr.calls).toEqual(['unknown/tool', 'unknown.tool']);
  });

  it('requires the tool field (TestServer_Execute_MissingTool)', async () => {
    const h = await serve(newCore(mockRegistry(), mockRouter(), { authenticator: testAuth() }));
    const resp = await keyed(h, 'POST', '/v1/execute', '{"arguments":{}}');
    expect(resp.status).toBe(400);
    expect(resp.body).toBe('{"error":"tool is required"}\n');
  });

  it('rejects an invalid manifest (TestServer_PublishTool_Invalid)', async () => {
    const h = await serve(newCore(mockRegistry(), mockRouter(), { authenticator: testAuth() }));
    const resp = await keyed(h, 'POST', '/v1/tools', '{"manifest":"invalid yaml: ["}');
    expect(resp.status).toBe(400);
    expect(resp.body.startsWith('{"error":"invalid manifest: ')).toBe(true);
  });

  it('reports pools without a warm-pool manager (TestServer_PoolStatus)', async () => {
    const h = await serve(newCore(mockRegistry(), mockRouter(), { authenticator: testAuth() }));
    const resp = await keyed(h, 'GET', '/v1/admin/pools');
    expect(resp.status).toBe(200);
    expect(resp.body).toBe('{"message":"warm pool manager not enabled","pools":[]}\n');
  });

  it('requires a valid API key (TestServer_WithAuthentication)', async () => {
    const auth = new KeyAuthenticator('X-API-Key');
    auth.registerKey('valid-key', { id: 'tenant1', name: 'Test Tenant' } as Tenant);
    const h = await serve(newCore(mockRegistry(tools(['test', 'Test'])), mockRouter(), { authenticator: auth }));
    let resp = await request(h.url + '/v1/tools');
    expect(resp.status).toBe(401);
    expect(resp.body).toBe('{"error":"unauthorized: missing API key"}\n');
    resp = await request(h.url + '/v1/tools', { headers: { 'X-API-Key': 'valid-key' } });
    expect(resp.status).toBe(200);
    resp = await request(h.url + '/v1/tools', { headers: { 'X-API-Key': 'invalid-key' } });
    expect(resp.status).toBe(401);
    expect(resp.body).toBe('{"error":"unauthorized: invalid API key"}\n');
  });

  it('rate limits per tenant and path (TestServer_RateLimiting)', async () => {
    const limiter = new TokenBucketLimiter(1, 1);
    cleanups.push(() => limiter.stop());
    const h = await serve(newCore(mockRegistry(tools(['test', 'Test'])), mockRouter(), { authenticator: testAuth(), rateLimiter: limiter }));
    expect((await keyed(h, 'GET', '/v1/tools')).status).toBe(200);
    const resp = await keyed(h, 'GET', '/v1/tools');
    expect(resp.status).toBe(429);
    expect(resp.body).toBe('{"error":"rate limit exceeded"}\n');
    expect(resp.headers.get('retry-after')).toMatch(/^[01]$/);
  });

  it('answers 503 on /v1/mcp without an MCP handler (TestServer_MCPMessage)', async () => {
    const h = await serve(newCore(mockRegistry(), mockRouter(), { authenticator: testAuth() }));
    const resp = await keyed(h, 'POST', '/v1/mcp', '{"jsonrpc":"2.0","id":1,"method":"ping"}');
    expect(resp.status).toBe(503);
    expect(resp.body).toBe('{"error":"MCP handler not configured"}\n');
  });

  it('rejects protected endpoints without a key when auth is ephemeral (TestServer_NoAuth_RejectsProtectedEndpoints)', async () => {
    const stderr = new CaptureStream();
    const h = await serve(newCore(mockRegistry(tools(['test', 'Test'])), mockRouter(), {}, { stderr }));
    expect(stderr.ephemeralKey()).toMatch(/^eph-[0-9a-f]{64}$/);
    for (const [method, path] of [
      ['GET', '/v1/tools'],
      ['POST', '/v1/execute'],
      ['POST', '/a2a'],
      ['POST', '/v1/mcp'],
    ]) {
      const resp = await request(h.url + path, { method });
      expect(resp.status, `${method} ${path}`).toBe(401);
    }
    // The generated key itself works, with the ephemeral paid tenant.
    expect((await request(h.url + '/v1/tools', { headers: { 'X-API-Key': stderr.ephemeralKey() } })).status).toBe(200);
  });

  it('keeps public endpoints open without auth (TestServer_NoAuth_PublicEndpointsStillWork)', async () => {
    const h = await serve(newCore(mockRegistry(tools(['test', 'Test'])), mockRouter()));
    expect((await request(h.url + '/health')).status).toBe(200);
    expect((await request(h.url + '/ready')).status).toBe(200);
    // No agents: the card answers 404, but never 401.
    const card = await request(h.url + '/.well-known/agent-card.json');
    expect(card.status).not.toBe(401);
  });
});

describe('cost endpoint', () => {
  function costServer(): { store: MemoryTaskStore; auth: KeyAuthenticator } {
    const auth = new KeyAuthenticator('X-API-Key');
    auth.registerKey('key-a', { id: 'tenant-a', name: 'Tenant A', tier: 'paid' });
    auth.registerKey('key-b', { id: 'tenant-b', name: 'Tenant B', tier: 'paid' });
    const store = new MemoryTaskStore(defaultTaskStoreConfig());
    cleanups.push(() => store.stop());
    return { store, auth };
  }

  it('requires auth (TestCostEndpoint_RequiresAuth)', async () => {
    const { store, auth } = costServer();
    const h = await serve(newCore(mockRegistry(tools(['test', 'Test'])), mockRouter(), { authenticator: auth, taskStore: store }));
    const resp = await request(h.url + '/v1/cost/ctx-123');
    expect(resp.status).toBe(401);
  });

  it('isolates tenants (TestCostEndpoint_TenantIsolation)', async () => {
    const { store, auth } = costServer();
    store.setContextTenant('ctx-owned-by-a', 'tenant-a');
    store.recordCost('ctx-owned-by-a', 'tool/foo', 'pod-1', 100);
    const h = await serve(newCore(mockRegistry(tools(['test', 'Test'])), mockRouter(), { authenticator: auth, taskStore: store }));
    let resp = await request(h.url + '/v1/cost/ctx-owned-by-a', { headers: { 'X-API-Key': 'key-a' } });
    expect(resp.status).toBe(200);
    expect(resp.body).toMatch(
      /^\{"by_agent":\{"pod-1":100\},"context_id":"ctx-owned-by-a","entries":\[\{"tool":"tool\/foo","pod":"pod-1","cost_stroops":100,"timestamp":"[^"]+"\}\],"total_stroops":100,"total_usdc":"0\.0000100"\}\n$/,
    );
    resp = await request(h.url + '/v1/cost/ctx-owned-by-a', { headers: { 'X-API-Key': 'key-b' } });
    expect(resp.status).toBe(403);
    expect(resp.body).toBe('{"error":"access denied: context belongs to another tenant"}\n');
  });

  it('answers an empty ledger for an unknown context', async () => {
    const { store, auth } = costServer();
    const h = await serve(newCore(mockRegistry(tools(['test', 'Test'])), mockRouter(), { authenticator: auth, taskStore: store }));
    const resp = await request(h.url + '/v1/cost/ctx-none', { headers: { 'X-API-Key': 'key-a' } });
    expect(resp.status).toBe(200);
    expect(resp.body).toBe('{"by_agent":{},"context_id":"ctx-none","entries":[],"total_stroops":0,"total_usdc":"0"}\n');
  });
});

describe('A2A tenant isolation', () => {
  async function a2aServer(): Promise<{ h: ApiHandle; store: MemoryTaskStore }> {
    const reg = mockRegistry(tools(['research-agent/web_search', 'Search']), [
      podSpec({
        name: 'research-agent',
        agentCard: { name: 'Research Agent', description: 'Test', version: '1.0.0', defaultInputModes: ['text'], defaultOutputModes: ['text'] },
        skills: [{ id: 'web-research', name: 'Web Research', description: 'Search the web', mapToTools: ['web_search'] }],
      }),
    ]);
    const rtr = mockRouter({ ok: true });
    const idx = new AgentIndex(reg);
    const store = new MemoryTaskStore(defaultTaskStoreConfig());
    cleanups.push(() => store.stop());
    const a2aHandler = new A2AHandler(store, rtr, idx, discardLogger());
    const auth = new KeyAuthenticator('X-API-Key');
    auth.registerKey('key-a', { id: 'tenant-a', name: 'Tenant A', tier: 'paid' });
    auth.registerKey('key-b', { id: 'tenant-b', name: 'Tenant B', tier: 'paid' });
    const h = await serve(newCore(reg, rtr, { authenticator: auth, agentIndex: idx, a2aHandler, taskStore: store }));
    return { h, store };
  }

  async function a2aCall(h: ApiHandle, key: string, method: string, params: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await request(h.url + '/a2a', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return { status: resp.status, body: JSON.parse(resp.body) as Record<string, unknown> };
  }

  it('lets only the owner read a task (TestA2A_TaskGet_RequiresTenantOwnership)', async () => {
    const { h } = await a2aServer();
    let resp = await a2aCall(h, 'key-a', 'message/send', {
      message: { role: 'user', parts: [{ kind: 'text', text: 'search for Go' }] },
      metadata: { skillId: 'web-research' },
      contextId: 'ctx-owned-by-a',
    });
    expect(resp.status).toBe(200);
    expect(resp.body.error).toBeUndefined();
    const taskId = (resp.body.result as { id: string }).id;
    expect(taskId).not.toBe('');
    resp = await a2aCall(h, 'key-a', 'tasks/get', { id: taskId });
    expect(resp.status).toBe(200);
    expect(resp.body.error).toBeUndefined();
    resp = await a2aCall(h, 'key-b', 'tasks/get', { id: taskId });
    expect(resp.status).toBe(200);
    expect(resp.body).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'task not found' } });
  });

  it('lets only the owner cancel a task (TestA2A_TaskCancel_RequiresTenantOwnership)', async () => {
    const { h, store } = await a2aServer();
    store.create({ id: 'task-for-cancel', contextId: 'ctx-cancel-test', status: { state: TaskState.Working, timestamp: '' } });
    store.setContextTenant('ctx-cancel-test', 'tenant-a');
    let resp = await a2aCall(h, 'key-a', 'tasks/cancel', { id: 'task-for-cancel' });
    expect(resp.status).toBe(200);
    expect(resp.body.error).toBeUndefined();
    store.create({ id: 'task-for-cancel-2', contextId: 'ctx-cancel-test-2', status: { state: TaskState.Working, timestamp: '' } });
    store.setContextTenant('ctx-cancel-test-2', 'tenant-a');
    resp = await a2aCall(h, 'key-b', 'tasks/cancel', { id: 'task-for-cancel-2' });
    expect(resp.status).toBe(200);
    expect(resp.body.error).toEqual({ code: -32602, message: 'task not found' });
    expect(store.get('task-for-cancel-2').status.state).not.toBe(TaskState.Canceled);
  });
});

describe('deploy path safety', () => {
  it('keeps sanitized names inside the upload dir (TestDeploy_FilenameSanitization)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mcp-meta-deploy-'));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    for (const name of ['../../../etc/passwd', '../../evil.sh', 'foo/../../../bar.txt', '../secret']) {
      const full = join(tmp, basename(name));
      writeFileSync(full, 'test');
      expect(relative(tmp, full).startsWith('..'), name).toBe(false);
    }
  });

  it('accepts a safe tree (TestValidateNoPathTraversal)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mcp-meta-deploy-'));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    mkdirSync(join(tmp, 'subdir'));
    writeFileSync(join(tmp, 'file.txt'), 'ok');
    writeFileSync(join(tmp, 'subdir', 'nested.txt'), 'ok');
    expect(() => validateNoPathTraversal(tmp)).not.toThrow();
  });

  it('reduces dot-dot names to their base (TestDeploy_DotDotFilenameBecomesBase)', () => {
    const cases: Record<string, string> = {
      '../../../etc/crontab': 'crontab',
      '../../secret.key': 'secret.key',
      'normal.txt': 'normal.txt',
      './local.txt': 'local.txt',
    };
    for (const [input, want] of Object.entries(cases)) expect(basename(input)).toBe(want);
  });
});
