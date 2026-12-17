// Port of test/e2e/{a2a_test.go, hardening_test.go}: the full stack (registry → supervisor → router → MCP/A2A → API
// server) on a free port, with the JS test pod as the tool process.
//
// The Go e2e tests send no API key; since NewServer generates an ephemeral key when no authenticator is configured,
// they would now get 401. The port reads the generated key from the captured stderr and sends it.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentIndex } from '@/a2a/agent-index';
import { A2AHandler } from '@/a2a/handler';
import { MemoryTaskStore, defaultTaskStoreConfig } from '@/a2a/taskstore';
import { ApiServer } from '@/api/server';
import { Context } from '@/common/context';
import { discardLogger } from '@/common/logger';
import { McpHandler } from '@/mcp/handler';
import { Registry } from '@/registry/registry';
import { Router } from '@/router/router';
import { Supervisor } from '@/supervisor/supervisor';
import { CaptureStream, newCore, request } from '@test/helpers/proc-api';
import { ProcessTracker, TESTPOD } from '@test/helpers/proc-pods';

const logger = discardLogger();
const tracker = new ProcessTracker();
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  expect(await tracker.reap()).toEqual([]);
});

interface TestServer {
  url: string;
  key: string;
  sup: Supervisor;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

/** Go's startServer / startA2AServer. */
async function startServer(manifestYAML: string, withA2A = false): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-meta-e2e-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, withA2A ? 'agent.yaml' : 'testpod.yaml'), manifestYAML);
  const reg = new Registry();
  reg.loadManifests(dir);
  expect(reg.validate()).toEqual([]);
  const sup = new Supervisor(logger, tracker.factory());
  const rtr = new Router(reg, sup, logger);
  sup.setInterPodHandlerWithContract((ctx, sourcePod, targetTool, args, contract) => rtr.internalCallWithContract(ctx, sourcePod, targetTool, args, contract));
  const mcpHandler = new McpHandler(reg, rtr, sup, logger);
  let a2a: { agentIndex: AgentIndex; a2aHandler: A2AHandler } | undefined;
  let taskStore: MemoryTaskStore | undefined;
  if (withA2A) {
    const agentIndex = new AgentIndex(reg);
    taskStore = new MemoryTaskStore(defaultTaskStoreConfig());
    a2a = { agentIndex, a2aHandler: new A2AHandler(taskStore, rtr, agentIndex, logger) };
  }
  const port = await freePort();
  const stderr = new CaptureStream();
  const core = newCore(reg, rtr, { host: '127.0.0.1', port, ...a2a }, { mcpHandler, stderr });
  const server = new ApiServer(core);
  await server.start();
  cleanups.push(async () => {
    await server.shutdown(5000);
    taskStore?.stop();
    const [ctx, cancel] = Context.background().withTimeout(5000);
    try {
      await sup.shutdown(ctx);
    } finally {
      cancel();
    }
  });
  const url = `http://127.0.0.1:${port}`;
  expect((await request(url + '/health')).status).toBe(200);
  return { url, key: stderr.ephemeralKey(), sup };
}

/** Go's httpDo, plus the ephemeral key. */
async function httpDo(ts: TestServer, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Headers }> {
  const h: Record<string, string> = { 'X-API-Key': ts.key, ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return request(ts.url + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function execute(ts: TestServer, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown>; headers: Headers }> {
  const resp = await httpDo(ts, 'POST', '/v1/execute', body, headers);
  return { status: resp.status, json: JSON.parse(resp.body) as Record<string, unknown>, headers: resp.headers };
}

async function a2aCall(ts: TestServer, method: string, params: unknown): Promise<Record<string, unknown>> {
  const resp = await httpDo(ts, 'POST', '/a2a', { jsonrpc: '2.0', id: 1, method, params });
  return JSON.parse(resp.body) as Record<string, unknown>;
}

const cmd = JSON.stringify(TESTPOD);

const baseManifest = (spec: string, tools: string) => `apiVersion: mcp-meta/v1
kind: ToolPod
metadata:
  name: testpod
  description: "E2E test pod"
spec:
  command: ["node", ${cmd}]
  callTimeout: 30s
  shutdownTimeout: 5s
${spec}  tools:
${tools}`;

const manifest = () =>
  baseManifest(
    '',
    `    - name: ping
      description: "Health check"
    - name: echo
      description: "Echo input"
    - name: very_slow
      description: "500ms sleep"
    - name: crash
      description: "Exit 1"
`,
  );

const manifestWithCircuitBreaker = () =>
  baseManifest(
    `  circuitBreaker:
    failureThreshold: 2
    resetTimeout: 500ms
    successThreshold: 1
`,
    `    - name: ping
      description: "Health check"
    - name: echo
      description: "Echo input"
    - name: very_slow
      description: "500ms sleep"
      timeout: 50ms
`,
  );

const manifestWithRetry = () =>
  baseManifest(
    `  retry:
    maxRetries: 2
    baseDelay: 10ms
    maxDelay: 50ms
  circuitBreaker:
    failureThreshold: 100
    resetTimeout: 30s
    successThreshold: 1
`,
    `    - name: very_slow
      description: "500ms sleep"
      timeout: 50ms
    - name: echo
      description: "Echo input"
`,
  );

const manifestWithSizeLimit = () =>
  baseManifest(
    `  maxResponseSize: 200
`,
    `    - name: echo
      description: "Echo input"
`,
  );

const agentManifest = () => `apiVersion: mcp-meta/v1
kind: AgentPod
metadata:
  name: test-agent
  description: "E2E test agent"
spec:
  command: ["node", ${cmd}]
  callTimeout: 30s
  shutdownTimeout: 5s
  tools:
    - name: echo
      description: "Echo tool"
    - name: ping
      description: "Ping tool"
  agentCard:
    name: "Test Agent"
    description: "E2E test agent for A2A protocol testing"
    version: "1.0.0"
    provider:
      organization: "MCP-Meta Tests"
    capabilities:
      streaming: false
      pushNotifications: true
    authentication:
      schemes:
        - scheme: bearer
    defaultInputModes: ["text"]
    defaultOutputModes: ["text"]
  skills:
    - id: "echo-skill"
      name: "Echo"
      description: "Echo back input"
      tags: ["test"]
      examples: ["Echo hello"]
      mapToTools: [echo]
    - id: "ping-skill"
      name: "Ping"
      description: "Health check"
      tags: ["test"]
      mapToTools: [ping]
`;

const textMessage = (text: string) => ({ role: 'user', parts: [{ kind: 'text', text }] });

describe('E2E hardening', () => {
  it('serves /health and /ready (TestE2E_HealthAndReady)', async () => {
    const ts = await startServer(manifest());
    const health = await httpDo(ts, 'GET', '/health');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body).status).toBe('ok');
    const ready = await httpDo(ts, 'GET', '/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toBe('{"status":"ready","tool_count":4}\n');
  });

  it('lists the manifest tools (TestE2E_ListTools)', async () => {
    const ts = await startServer(manifest());
    const resp = await httpDo(ts, 'GET', '/v1/tools');
    expect(resp.status).toBe(200);
    const { tools, totalCount } = JSON.parse(resp.body) as { tools: { slug: string }[]; totalCount: number };
    expect(totalCount).toBe(4);
    expect(tools.map((t) => t.slug)).toEqual(['testpod/crash', 'testpod/echo', 'testpod/ping', 'testpod/very_slow']);
  });

  it('executes ping on a real pod (TestE2E_ExecuteTool_Ping)', async () => {
    const ts = await startServer(manifest());
    const { status, json } = await execute(ts, { tool: 'testpod.ping', arguments: {} });
    expect(status).toBe(200);
    expect(json.error).toBeUndefined();
    expect(json.result).toEqual({ replica: 'testpod-0', status: 'ok' });
  });

  it('executes echo (TestE2E_ExecuteTool_Echo)', async () => {
    const ts = await startServer(manifest());
    const { status, json } = await execute(ts, { tool: 'testpod.echo', arguments: { message: 'hello e2e', number: 42 } });
    expect(status).toBe(200);
    expect(json.error).toBeUndefined();
    expect(json.result).toEqual({ handled_by: 'testpod-0', message: 'hello e2e', number: 42 });
  });

  it('reports an unknown tool in the body (TestE2E_ExecuteTool_NotFound)', async () => {
    const ts = await startServer(manifest());
    const { status, json } = await execute(ts, { tool: 'nonexistent.tool' });
    expect(status).toBe(200);
    expect(json.error).toBe('tool not found: nonexistent.tool');
  });

  it('calls a tool over MCP (TestE2E_MCP_ToolsCall)', async () => {
    const ts = await startServer(manifest());
    const resp = await httpDo(ts, 'POST', '/v1/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { message: 'mcp e2e' } } });
    expect(resp.status).toBe(200);
    const body = JSON.parse(resp.body) as Record<string, unknown>;
    expect(body.error).toBeUndefined();
    expect(body).toMatchObject({ jsonrpc: '2.0', id: 1 });
    expect(JSON.stringify(body.result)).toContain('mcp e2e');
  });

  it('lists tools over MCP (TestE2E_MCP_ToolsList)', async () => {
    const ts = await startServer(manifest());
    const resp = await httpDo(ts, 'POST', '/v1/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(resp.status).toBe(200);
    const body = JSON.parse(resp.body) as { error?: unknown; result: { tools: unknown[] } };
    expect(body.error).toBeUndefined();
    expect(body.result.tools.length).toBeGreaterThan(0);
  });

  it('keeps a provided correlation ID (TestE2E_CorrelationID_Provided)', async () => {
    const ts = await startServer(manifest());
    const { headers, json } = await execute(ts, { tool: 'testpod.ping', arguments: {} }, { 'X-Request-ID': 'e2e-corr-id-999' });
    expect(headers.get('x-request-id')).toBe('e2e-corr-id-999');
    expect(json.requestId).toBe('e2e-corr-id-999');
  });

  it('generates a 32-hex correlation ID (TestE2E_CorrelationID_AutoGenerated)', async () => {
    const ts = await startServer(manifest());
    expect((await execute(ts, { tool: 'testpod.ping', arguments: {} })).status).toBe(200);
    const { headers, json } = await execute(ts, { tool: 'testpod.ping', arguments: {} });
    const id = headers.get('x-request-id') ?? '';
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(json.requestId).toBe(id);
  });

  it('exposes tool and pod metrics (TestE2E_Metrics_Endpoint)', async () => {
    const ts = await startServer(manifest());
    await execute(ts, { tool: 'testpod.ping', arguments: {} });
    const resp = await httpDo(ts, 'GET', '/metrics');
    expect(resp.status).toBe(200);
    expect(resp.body).toContain('mcp_tool_calls_total');
    expect(resp.body).toContain('mcp_tool_call_duration_seconds');
    expect(resp.body).toContain('mcp_pod_spawns_total');
  });

  it('trips the circuit breaker and recovers (TestE2E_CircuitBreaker_TripsAndRecovers)', async () => {
    const ts = await startServer(manifestWithCircuitBreaker());
    for (let i = 0; i < 2; i++) {
      const { status, json } = await execute(ts, { tool: 'testpod.very_slow', arguments: {} });
      expect(status).toBe(200);
      expect(json.error).toBe('tool testpod.very_slow timed out after 50ms');
    }
    const open = await execute(ts, { tool: 'testpod.echo', arguments: { message: 'should fail' } });
    expect(open.status).toBe(200);
    expect(open.json.error as string).toContain('circuit');
    await sleep(1200);
    const recovered = await execute(ts, { tool: 'testpod.echo', arguments: { message: 'recovered' } });
    expect(recovered.status).toBe(200);
    expect(recovered.json.error).toBeUndefined();
    expect((recovered.json.result as Record<string, unknown>).message).toBe('recovered');
  });

  it('retries timeouts and counts the retries (TestE2E_Retry)', async () => {
    const ts = await startServer(manifestWithRetry());
    expect((await execute(ts, { tool: 'testpod.echo', arguments: { message: 'warmup' } })).status).toBe(200);
    const { status, json } = await execute(ts, { tool: 'testpod.very_slow', arguments: {} });
    expect(status).toBe(200);
    expect(json.error).toBe('tool testpod.very_slow timed out after 50ms');
    const metrics = await httpDo(ts, 'GET', '/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.body).toContain('mcp_retry_total');
    // Go only logs this; label order differs (client_golang sorts label names, prom-client keeps insertion order).
    expect(metrics.body).toMatch(/mcp_retry_total\{[^}]*attempt="1"/);
  });

  it('truncates responses over maxResponseSize (TestE2E_OutputSizeLimit)', async () => {
    const ts = await startServer(manifestWithSizeLimit());
    const { status, json } = await execute(ts, { tool: 'testpod.echo', arguments: { message: 'A'.repeat(500) } });
    expect(status).toBe(200);
    expect(json.error).toBeUndefined();
    const result = json.result as Record<string, unknown>;
    expect(result._truncated).toBe(true);
    expect(result._max_size).toBe(200);
    expect(result._original_size as number).toBeGreaterThan(200);
  });
});

describe('E2E A2A', () => {
  it('serves the aggregated agent card (TestE2E_A2A_AgentCard)', async () => {
    const ts = await startServer(agentManifest(), true);
    const resp = await httpDo(ts, 'GET', '/.well-known/agent-card.json');
    expect(resp.status).toBe(200);
    const card = JSON.parse(resp.body) as { name: string; skills: { id: string }[]; url: string; capabilities?: { pushNotifications?: boolean } };
    expect(card.name).toBe('MCP-Meta Agent');
    expect(card.skills.map((s) => s.id)).toEqual(['echo-skill', 'ping-skill']);
    expect(card.url).not.toBe('');
    expect(card.capabilities?.pushNotifications).toBe(true);
  });

  it('answers 404 for the card without agents (TestE2E_A2A_AgentCard_NoAgents)', async () => {
    const ts = await startServer(manifest());
    expect((await httpDo(ts, 'GET', '/.well-known/agent-card.json')).status).toBe(404);
  });

  it('completes a message/send (TestE2E_A2A_MessageSend_Success)', async () => {
    const ts = await startServer(agentManifest(), true);
    const resp = await a2aCall(ts, 'message/send', { message: textMessage('hello agent'), metadata: { skillId: 'echo-skill' }, contextId: 'ctx-e2e-test' });
    expect(resp.error).toBeUndefined();
    const result = resp.result as { id: string; contextId: string; status: { state: string }; artifacts?: unknown[] };
    expect(result.id).not.toBe('');
    expect(result.contextId).toBe('ctx-e2e-test');
    expect(result.status.state).toBe('completed');
    expect(result.artifacts?.length).toBeGreaterThan(0);
  });

  it('completes a ping skill with a generated context (TestE2E_A2A_MessageSend_Ping)', async () => {
    const ts = await startServer(agentManifest(), true);
    const resp = await a2aCall(ts, 'message/send', { message: textMessage('ping'), metadata: { skillId: 'ping-skill' } });
    expect(resp.error).toBeUndefined();
    const result = resp.result as { contextId: string; status: { state: string } };
    expect(result.status.state).toBe('completed');
    expect(result.contextId).not.toBe('');
  });

  it('gets a task (TestE2E_A2A_TasksGet)', async () => {
    const ts = await startServer(agentManifest(), true);
    const sent = await a2aCall(ts, 'message/send', { message: textMessage('test'), metadata: { skillId: 'echo-skill' } });
    const taskId = (sent.result as { id: string }).id;
    const got = await a2aCall(ts, 'tasks/get', { id: taskId });
    expect(got.error).toBeUndefined();
    expect((got.result as { id: string }).id).toBe(taskId);
  });

  it('answers tasks/cancel on a finished task (TestE2E_A2A_TasksCancel)', async () => {
    const ts = await startServer(agentManifest(), true);
    const sent = await a2aCall(ts, 'message/send', { message: textMessage('cancel me'), metadata: { skillId: 'echo-skill' } });
    const taskId = (sent.result as { id: string }).id;
    const resp = await a2aCall(ts, 'tasks/cancel', { id: taskId });
    // Go accepts either a result or an error for a terminal task; one of them must be there.
    expect(resp.result !== undefined || resp.error !== undefined).toBe(true);
  });

  it('falls back to inference for an unknown skill (TestE2E_A2A_UnknownSkill)', async () => {
    // The Go test expects an error, but Go's handleMessageSend falls back to inferSkill → classifyByKeywords, which
    // returns the first skill; the Go test fails against its own handler. The port asserts the handler's behaviour.
    const ts = await startServer(agentManifest(), true);
    const resp = await a2aCall(ts, 'message/send', { message: textMessage('hello'), metadata: { skillId: 'nonexistent-skill' } });
    expect(resp.error).toBeUndefined();
    expect((resp.result as { status: { state: string } }).status.state).toBe('completed');
  });

  it('rejects message/send when no skill resolves', async () => {
    const ts = await startServer(manifest(), true);
    const resp = await a2aCall(ts, 'message/send', { message: textMessage('hello'), metadata: { skillId: 'nonexistent-skill' } });
    expect(resp.error).toEqual({ code: -32602, message: 'cannot resolve skill: skill not found: ' });
  });

  it('rejects an unknown method (TestE2E_A2A_UnknownMethod)', async () => {
    const ts = await startServer(agentManifest(), true);
    const resp = await a2aCall(ts, 'bogus/method', {});
    expect(resp.error).toMatchObject({ code: -32601 });
  });

  it('completes without a push webhook (TestE2E_A2A_PushNotification)', async () => {
    const ts = await startServer(agentManifest(), true);
    const resp = await a2aCall(ts, 'message/send', { message: textMessage('push test'), metadata: { skillId: 'echo-skill' } });
    expect(resp.error).toBeUndefined();
    expect((resp.result as { status: { state: string } }).status.state).toBe('completed');
  });

  it('runs discover → send → get → metrics (TestE2E_A2A_FullLifecycle)', async () => {
    const ts = await startServer(agentManifest(), true);
    const cardResp = await httpDo(ts, 'GET', '/.well-known/agent-card.json');
    expect(cardResp.status).toBe(200);
    const skillId = (JSON.parse(cardResp.body) as { skills: { id: string }[] }).skills[0].id;
    const sent = await a2aCall(ts, 'message/send', { message: textMessage('full lifecycle test'), metadata: { skillId }, contextId: 'ctx-lifecycle' });
    expect(sent.error).toBeUndefined();
    const taskId = (sent.result as { id: string }).id;
    const got = await a2aCall(ts, 'tasks/get', { id: taskId });
    expect(got.error).toBeUndefined();
    const task = got.result as { status: { state: string }; artifacts?: unknown[]; contextId: string };
    expect(task.status.state).toBe('completed');
    expect(task.artifacts?.length).toBeGreaterThan(0);
    expect(task.contextId).toBe('ctx-lifecycle');
    const metrics = await httpDo(ts, 'GET', '/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.body).toContain('mcp_tool_calls_total');
  });
});
