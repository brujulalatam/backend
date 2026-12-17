// Port of internal/runtime/{runtime_test.go, subprocess_integration_test.go, drun_integration_test.go}. The drun tests
// run against a fake ContainerBackend whose "containers" exec the JS test pod; only a real-Docker smoke test needs a
// daemon and is opt-in.
import { spawn, type ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, DeadlineExceeded } from '@/common/context';
import { Logger, discardLogger } from '@/common/logger';
import type { ContractExpectation } from '@/jsonrpc/jsonrpc';
import type { PodSpec } from '@/registry/manifest';
import { CliContainerBackend, DrunRuntime, type ContainerBackend, type ContainerSpec } from '@/runtime/drun';
import {
  InstanceState,
  RuntimeRpcError,
  parseMemory,
  parseResourceLimits,
  type Instance,
  type InstanceSpec,
  type InstanceStatus,
  type ResourceLimits,
} from '@/runtime/runtime';
import { SubprocessRuntime } from '@/runtime/subprocess';
import { StdioPeer, interPodErrorResponse } from '@/supervisor/pod';
import { JsonRpcError } from '@/jsonrpc/jsonrpc';
import { ENVPOD, FIXTURES_DIR, ProcessTracker, TESTPOD, isAlive, podSpec, waitFor } from '@test/helpers/proc-pods';

const bg = Context.background();
const logger = discardLogger();
const tracker = new ProcessTracker();
const runtimes: { close(): Promise<void> }[] = [];

function capture(level: 'debug' | 'info' | 'warn' | 'error' = 'info'): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return { logger: new Logger({ level, json: false, write: (line) => lines.push(line) }), lines };
}

function newSubprocessRuntime(log: Logger = logger): SubprocessRuntime {
  const rt = new SubprocessRuntime(log);
  runtimes.push(rt);
  return rt;
}

function instanceSpec(name: string, overrides: Partial<PodSpec> = {}, extra: Partial<InstanceSpec> = {}): InstanceSpec {
  return { name, podSpec: podSpec({ name, ...overrides }), resources: parseResourceLimits(undefined), ...extra };
}

async function spawnTracked(rt: { spawn(ctx: Context, spec: InstanceSpec): Promise<Instance> }, spec: InstanceSpec): Promise<Instance> {
  const inst = await rt.spawn(bg, spec);
  tracker.track(inst.status().pid);
  return inst;
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.close().catch(() => undefined);
  expect(await tracker.reap()).toEqual([]);
});

describe('runtime types', () => {
  it('uses defaults without a spec (TestParseResourceLimits_NilSpec)', () => {
    expect(parseResourceLimits(undefined)).toEqual({ cpuCores: 0.5, memoryMB: 256, diskMB: 1024, maxRuntime: 5 * 60_000 });
  });

  it('parses every field (TestParseResourceLimits_WithSpec)', () => {
    expect(parseResourceLimits({ cpu: '2', memory: '512Mi', ephemeralStorage: '2Gi', timeout: 10 * 60_000 })).toEqual({
      cpuCores: 2,
      memoryMB: 512,
      diskMB: 2048,
      maxRuntime: 10 * 60_000,
    });
  });

  it('keeps defaults for missing fields (TestParseResourceLimits_PartialSpec)', () => {
    const limits = parseResourceLimits({ cpu: '1.5' });
    expect(limits.cpuCores).toBe(1.5);
    expect(limits.memoryMB).toBe(256);
  });

  it.each([
    ['', 256],
    ['256', 256],
    ['256Mi', 256],
    ['256M', 256],
    ['1Gi', 1024],
    ['1G', 1024],
    ['1Ti', 1048576],
    ['1T', 1048576],
    ['512Ki', 0],
    ['1024Ki', 1],
    ['100', 100],
  ])('parses memory %j (TestParseMemory)', (input, want) => {
    expect(parseMemory(input)).toBe(want);
  });

  it.each([
    ['0', 0],
    ['1', 1],
    ['1024', 1024],
    ['1K', 0],
    ['2048Ki', 2],
    ['2G', 2048],
    ['0Gi', 0],
    ['10Ti', 10485760],
    ['unknown', 0],
  ])('parses memory edge case %j (TestParseMemory_EdgeCases)', (input, want) => {
    expect(parseMemory(input)).toBe(want);
  });

  it('names the instance states (TestInstanceStates)', () => {
    expect([InstanceState.Starting, InstanceState.Running, InstanceState.Stopping, InstanceState.Stopped, InstanceState.Crashed]).toEqual([
      'starting',
      'running',
      'stopping',
      'stopped',
      'crashed',
    ]);
  });

  it('holds an instance spec (TestInstanceSpec)', () => {
    const spec: InstanceSpec = {
      name: 'test-instance',
      podSpec: podSpec({ name: 'test-pod', command: ['python', 'main.py'] }),
      image: 'test-image:latest',
      replicaId: 'test-0',
      env: { FOO: 'bar' },
      resources: { cpuCores: 1, memoryMB: 512, diskMB: 1024, maxRuntime: 5 * 60_000 },
    };
    expect(spec.name).toBe('test-instance');
    expect(spec.replicaId).toBe('test-0');
    expect(spec.env?.FOO).toBe('bar');
  });

  it('holds an instance status (TestInstanceStatus)', () => {
    const status: InstanceStatus = {
      id: 'inst-123',
      name: 'my-pod',
      state: InstanceState.Running,
      pid: 12345,
      address: 'localhost:8080',
      startedAt: new Date(),
      callCount: 100,
      lastError: '',
    };
    expect(status).toMatchObject({ id: 'inst-123', state: 'running', pid: 12345, callCount: 100 });
  });

  it('holds a contract expectation (TestContractExpectation)', () => {
    const ce: ContractExpectation = { id: 'test-contract', version: '1.0.0', schema_hash: 'sha256:abc123' };
    expect(ce).toEqual({ id: 'test-contract', version: '1.0.0', schema_hash: 'sha256:abc123' });
  });

  it('holds resource limits (TestResourceLimits)', () => {
    const limits: ResourceLimits = { cpuCores: 2.5, memoryMB: 1024, diskMB: 4096, maxRuntime: 30 * 60_000 };
    expect(limits).toEqual({ cpuCores: 2.5, memoryMB: 1024, diskMB: 4096, maxRuntime: 1_800_000 });
  });

  it('formats runtime JSON-RPC errors like Go (TestJsonRPCError_Error)', () => {
    const err = new RuntimeRpcError(-32600, 'Invalid Request');
    expect(err.message).toBe('JSON-RPC error -32600: Invalid Request');
    expect(err).not.toBeInstanceOf(JsonRpcError);
  });
});

describe('SubprocessRuntime', () => {
  it('builds with a logger (TestNewSubprocessRuntime)', () => {
    // Go substitutes a default logger for nil; the TS constructor requires one.
    expect(newSubprocessRuntime()).toBeInstanceOf(SubprocessRuntime);
  });

  it('is named "subprocess" (TestSubprocessRuntime_Name)', () => {
    expect(newSubprocessRuntime().name()).toBe('subprocess');
  });

  it('closes with no instances (TestSubprocessRuntime_Close_Empty)', async () => {
    await expect(newSubprocessRuntime().close()).resolves.toBeUndefined();
  });

  it('requires a PodSpec (TestSubprocessRuntime_Spawn_NilPodSpec)', async () => {
    await expect(newSubprocessRuntime().spawn(bg, { name: 'test', resources: parseResourceLimits(undefined) })).rejects.toThrow('PodSpec is required');
  });

  it('requires a command (TestSubprocessRuntime_Spawn_EmptyCommand)', async () => {
    await expect(newSubprocessRuntime().spawn(bg, instanceSpec('test', { name: 'test-pod', command: [] }))).rejects.toThrow('pod test: empty command');
  });

  it('stops idempotently (TestSubprocessInstance_Stop_Idempotent)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('stop-idempotent-test', { shutdownTimeout: 5000 }));
    await expect(inst.stop(bg)).resolves.toBeUndefined();
    await expect(inst.stop(bg)).resolves.toBeUndefined();
    await expect(inst.stop(bg)).resolves.toBeUndefined();
  });

  it('refuses calls once stopped (TestSubprocessInstance_Call_NotRunning)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('call-notrunning-test'));
    await inst.stop(bg);
    await expect(inst.call(bg, 'ping')).rejects.toThrow('instance call-notrunning-test is not running (state: stopped)');
  });

  it('runs from the workdir (TestSubprocessInstance_WorkdirConfiguration)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('workdir-test', { command: ['node', './testpod.mjs'], workdir: FIXTURES_DIR }));
    expect(((await inst.call(bg, 'ping')) as Record<string, string>).status).toBe('ok');
  });

  it('keeps running with a fast health check (TestSubprocessInstance_HealthCheck_Enabled)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('healthcheck-test', { healthCheck: { enabled: true, interval: 100 } }));
    await sleep(250);
    expect(inst.status().state).toBe(InstanceState.Running);
    expect(await waitFor(() => inst.status().callCount >= 2, 2000)).toBe(true);
  });

  it('starts with the default health-check interval (TestSubprocessInstance_HealthCheck_DefaultInterval)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('healthcheck-default-test', { healthCheck: { enabled: true, interval: 0 } }));
    expect(inst.status().state).toBe(InstanceState.Running);
  });

  it('kills the instance after the shutdown timeout (TestSubprocessInstance_Stop_ShutdownTimeout)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('shutdown-timeout-test', { shutdownTimeout: 100 }));
    const busy = inst.call(bg, 'slow_call', { duration_ms: 5000 }).catch((err: Error) => err);
    await sleep(50);
    const start = Date.now();
    await inst.stop(bg);
    expect(Date.now() - start).toBeLessThan(2000);
    expect([InstanceState.Stopped, InstanceState.Crashed]).toContain(inst.status().state);
    expect(((await busy) as Error).message).toBe('instance shutdown-timeout-test died while waiting for response');
  });

  it('ignores a late response for an abandoned call (TestSubprocessInstance_RouteResponse_UnknownID)', async () => {
    const { logger: log, lines } = capture('warn');
    const inst = await spawnTracked(newSubprocessRuntime(log), instanceSpec('route-unknown-test'));
    const [ctx, cancel] = bg.withTimeout(1);
    await expect(inst.call(ctx, 'slow')).rejects.toBe(DeadlineExceeded);
    cancel();
    // Go sleeps 200 ms; the pod may still be loading under load, so wait for the late response instead.
    expect(await waitFor(() => lines.some((l) => l.includes('msg="received response for unknown request"') && l.includes('id=1')), 3000)).toBe(true);
    expect(inst.status().state).toBe(InstanceState.Running);
  });

  it('stops every instance on close (TestSubprocessRuntime_Close_WithInstances)', async () => {
    const rt = newSubprocessRuntime();
    const instances: Instance[] = [];
    for (let i = 0; i < 3; i++) {
      const inst = await spawnTracked(rt, instanceSpec(`close-test-${i}`));
      expect(inst.status().state).toBe(InstanceState.Running);
      instances.push(inst);
    }
    await rt.close();
    await sleep(200);
    for (const inst of instances) expect(inst.status().state).not.toBe(InstanceState.Running);
  });

  it('reports a crash (TestSubprocessInstance_HealthCheck_WhenCrashed)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('healthcheck-crash-test', { healthCheck: { enabled: true, interval: 50 } }));
    await inst.call(bg, 'crash').catch(() => undefined);
    await sleep(200);
    expect([InstanceState.Crashed, InstanceState.Stopped]).toContain(inst.status().state);
  });

  it('merges spec env, instance env and the replica ID (TestSubprocessRuntime_Spawn_WithEnvVars)', async () => {
    const inst = await spawnTracked(
      newSubprocessRuntime(),
      instanceSpec('env-test', { command: ['node', ENVPOD], env: { POD_ENV_VAR: 'from-podspec' } }, { env: { INSTANCE_ENV_VAR: 'from-instancespec' }, replicaId: 'test-replica-0' }),
    );
    expect(((await inst.call(bg, 'ping')) as Record<string, string>).status).toBe('ok');
    const { env } = (await inst.call(bg, 'env')) as { env: Record<string, string> };
    expect(env).toMatchObject({ POD_ENV_VAR: 'from-podspec', INSTANCE_ENV_VAR: 'from-instancespec', POD_REPLICA_ID: 'test-replica-0' });
  });

  it('records the exit status of a crash (TestSubprocessInstance_Status_LastError)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('last-error-test'));
    expect(inst.status().lastError).toBe('');
    await inst.call(bg, 'crash').catch(() => undefined);
    await sleep(200);
    expect(inst.status().state).toBe(InstanceState.Crashed);
    expect(inst.status().lastError).toBe('exit status 1');
  });

  it('returns the pod error for an unknown method (TestSubprocessInstance_MethodNotFound)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('method-notfound-test'));
    await expect(inst.call(bg, 'nonexistent_method')).rejects.toThrow('JSON-RPC error -32601: method not found: nonexistent_method');
  });

  it('fails to spawn in a missing workdir (TestSubprocessRuntime_Spawn_InvalidWorkdir)', async () => {
    const dir = '/nonexistent/directory/that/does/not/exist';
    await expect(newSubprocessRuntime().spawn(bg, instanceSpec('invalid-workdir-test', { command: ['node', './main.js'], workdir: dir }))).rejects.toThrow(
      `start process: fork/exec ${process.execPath}: no such file or directory`,
    );
  });

  it('settles calls when the instance dies (TestSubprocessInstance_Call_InstanceDied)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('instance-died-test'));
    const crash = sleep(20).then(() => inst.call(bg, 'crash').catch((err: Error) => err));
    const slow = await inst.call(bg, 'slow_call', { duration_ms: 100 }).catch((err: Error) => err);
    // The test pod serves one request at a time, so the slow call completes before the crash runs.
    expect(slow).toMatchObject({ status: 'ok', duration_ms: 100 });
    expect(((await crash) as Error).message).toBe('instance instance-died-test died while waiting for response');
    await sleep(200);
    expect([InstanceState.Crashed, InstanceState.Stopped]).toContain(inst.status().state);
  });

  it('counts calls (TestSubprocessInstance_CallCount)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('callcount-test'));
    for (let i = 0; i < 10; i++) await inst.call(bg, 'ping');
    expect(inst.status().callCount).toBeGreaterThanOrEqual(10);
  });

  it('surfaces the JSON-RPC error code (TestSubprocessInstance_JSONRPCError)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('jsonrpc-error-test'));
    const err = await inst.call(bg, 'unknown_method_xyz').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RuntimeRpcError);
    expect(err).toMatchObject({ code: -32601, rpcMessage: 'method not found: unknown_method_xyz' });
  });

  it('works with a custom logger (TestSubprocessInstance_Spawn_CustomLogger)', async () => {
    const { logger: log } = capture('error');
    const inst = await spawnTracked(newSubprocessRuntime(log), instanceSpec('custom-logger-test'));
    expect(((await inst.call(bg, 'ping')) as Record<string, string>).status).toBe('ok');
  });

  it('accepts an inter-pod handler (TestSubprocessInstance_SetInterPodHandler_Unit)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('interpod-handler-unit-test'));
    let called = false;
    inst.setInterPodHandler(async () => {
      called = true;
      return { result: 'ok' };
    });
    expect(((await inst.call(bg, 'ping')) as Record<string, string>).status).toBe('ok');
    expect(called).toBe(false);
  });

  it('passes the replica ID (TestSubprocessInstance_WithReplicaID)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('replica-test', {}, { replicaId: 'replica-42' }));
    expect(((await inst.call(bg, 'ping')) as Record<string, string>).replica).toBe('replica-42');
  });

  it('passes the instance env (TestSubprocessInstance_WithSpecEnv)', async () => {
    const inst = await spawnTracked(
      newSubprocessRuntime(),
      instanceSpec('spec-env-test', { command: ['node', ENVPOD] }, { env: { CUSTOM_VAR_1: 'value1', CUSTOM_VAR_2: 'value2' } }),
    );
    expect(((await inst.call(bg, 'ping')) as Record<string, string>).status).toBe('ok');
    const { env } = (await inst.call(bg, 'env')) as { env: Record<string, string> };
    expect(env).toMatchObject({ CUSTOM_VAR_1: 'value1', CUSTOM_VAR_2: 'value2' });
  });

  it('moves from running to stopped (TestSubprocessInstance_StateTransitions)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('state-transitions-test'));
    expect(inst.status().state).toBe(InstanceState.Running);
    await inst.stop(bg);
    expect(inst.status().state).toBe(InstanceState.Stopped);
  });

  it('routes an inter-pod call to the handler (TestSubprocessInstance_InterPodCall)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('interpod-call-test'));
    const calls: string[] = [];
    inst.setInterPodHandler(async (_ctx, sourcePod, targetTool) => {
      calls.push(`${sourcePod}->${targetTool}`);
      return { result: 'handled' };
    });
    await inst.call(bg, 'call_external', { tool: 'test_tool' });
    await expect.poll(() => calls, { timeout: 500 }).toEqual(['interpod-call-test->test_tool']);
  });

  it('answers an unknown inter-pod method (TestSubprocessInstance_InterPodCall_UnknownMethod)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('interpod-unknown-test'));
    expect(await inst.call(bg, 'call_unknown_interpod')).toEqual({ status: 'unknown_method_sent' });
    await sleep(100);
  });

  it('answers an inter-pod call without a handler (TestSubprocessInstance_InterPodCall_NoHandler)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('interpod-nohandler-test'));
    expect(((await inst.call(bg, 'call_external', { tool: 'test_tool' })) as Record<string, string>).status).toBe('inter_pod_call_sent');
    await sleep(100);
  });
});

describe('SubprocessRuntime integration', () => {
  it('runs a full lifecycle without leaking processes (TestSubprocessInstance_FullLifecycle)', async () => {
    const rt = newSubprocessRuntime();
    const inst = await spawnTracked(rt, instanceSpec('lifecycle-test', { callTimeout: 30_000, shutdownTimeout: 5000 }));
    const pid = inst.status().pid;
    expect(inst.status().state).toBe(InstanceState.Running);
    expect(pid).not.toBe(0);
    expect(((await inst.call(bg, 'ping')) as Record<string, string>).status).toBe('ok');
    await inst.stop(bg);
    expect([InstanceState.Stopped, InstanceState.Crashed]).toContain(inst.status().state);
    await rt.close();
    // Go counts zombie processes with ps; the port checks that the child itself is gone.
    await sleep(200);
    expect(isAlive(pid)).toBe(false);
  });

  it('serves concurrent calls on several instances (TestSubprocessInstance_MultipleInstances)', async () => {
    const rt = newSubprocessRuntime();
    const instances: Instance[] = [];
    for (let i = 0; i < 3; i++) instances.push(await spawnTracked(rt, instanceSpec(`multi-test-${i}`, { callTimeout: 30_000 }, { replicaId: `replica-${i}` })));
    const results = await Promise.allSettled(instances.flatMap((inst) => [0, 1, 2].map(() => inst.call(bg, 'ping'))));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const pids = instances.map((i) => i.status().pid);
    await rt.close();
    await sleep(300);
    for (const pid of pids) expect(isAlive(pid)).toBe(false);
  });

  it('echoes arguments (TestSubprocessInstance_Echo)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('echo-test', { callTimeout: 30_000 }));
    expect(await inst.call(bg, 'echo', { message: 'hello world', count: 42 })).toEqual({ count: 42, handled_by: '', message: 'hello world' });
  });

  it('fails calls after a crash (TestSubprocessInstance_Crash)', async () => {
    const rt = newSubprocessRuntime();
    const inst = await spawnTracked(rt, instanceSpec('crash-test', { callTimeout: 30_000 }));
    const pid = inst.status().pid;
    await inst.call(bg, 'crash').catch(() => undefined);
    await sleep(300);
    expect([InstanceState.Crashed, InstanceState.Stopped]).toContain(inst.status().state);
    await expect(inst.call(bg, 'ping')).rejects.toThrow('instance crash-test is not running (state: crashed)');
    await rt.close();
    expect(isAlive(pid)).toBe(false);
  });

  it('times out with the context deadline (TestSubprocessInstance_Timeout)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('timeout-test', { callTimeout: 30_000 }));
    const [ctx, cancel] = bg.withTimeout(100);
    // Go calls "slow" (100 ms) against a 100 ms deadline, a race; "very_slow" (500 ms) keeps the intent without it.
    await expect(inst.call(ctx, 'very_slow', { duration_ms: 2000 })).rejects.toBe(DeadlineExceeded);
    cancel();
  });

  it('has an ID and a name (TestSubprocessInstance_ID_Name)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('id-name-test'));
    expect(inst.id()).toMatch(/^id-name-test-\d+$/);
    expect(inst.name()).toBe('id-name-test');
  });

  it('counts exactly the calls made (TestSubprocessInstance_StatusCallCount)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('status-test'));
    const initial = inst.status().callCount;
    for (let i = 0; i < 5; i++) await inst.call(bg, 'ping');
    expect(inst.status().callCount).toBe(initial + 5);
  });

  it('does not call the handler on registration (TestSubprocessInstance_SetInterPodHandler)', async () => {
    const inst = await spawnTracked(newSubprocessRuntime(), instanceSpec('interpod-test'));
    let called = false;
    inst.setInterPodHandler(async () => {
      called = true;
      return { result: 'ok' };
    });
    expect(called).toBe(false);
  });

  it('starts with env from both specs (TestSubprocessInstance_EnvironmentVariables)', async () => {
    const inst = await spawnTracked(
      newSubprocessRuntime(),
      instanceSpec('env-test', { command: ['node', ENVPOD], env: { TEST_VAR: 'pod-spec-value' } }, { env: { SPEC_VAR: 'instance-spec-value' }, replicaId: 'replica-0' }),
    );
    const { env } = (await inst.call(bg, 'env')) as { env: Record<string, string> };
    expect(env).toMatchObject({ TEST_VAR: 'pod-spec-value', SPEC_VAR: 'instance-spec-value', POD_REPLICA_ID: 'replica-0' });
  });

  it('leaves no process behind after spawn/stop cycles (TestSubprocessRuntime_NoLeaks)', async () => {
    const rt = newSubprocessRuntime();
    const pids: number[] = [];
    for (let cycle = 0; cycle < 10; cycle++) {
      const inst = await spawnTracked(rt, instanceSpec(`leak-test-${cycle}`));
      pids.push(inst.status().pid);
      await inst.call(bg, 'ping');
      await inst.stop(bg);
    }
    await rt.close();
    await sleep(500);
    expect(pids.filter((pid) => isAlive(pid))).toEqual([]);
  });

  it('keeps memory growth bounded (TestSubprocessRuntime_MemoryUsage)', async () => {
    const before = process.memoryUsage().heapUsed;
    const rt = newSubprocessRuntime();
    for (let cycle = 0; cycle < 5; cycle++) {
      const inst = await spawnTracked(rt, instanceSpec(`mem-test-${cycle}`));
      for (let i = 0; i < 10; i++) await inst.call(bg, 'echo', { data: 'test data for memory check' });
      await inst.stop(bg);
    }
    await rt.close();
    await sleep(100);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(50 * 1024 * 1024);
  });
});

describe('inter-pod answers', () => {
  function peer(mode: 'jsonrpc-only' | 'all-as-pod-error' | 'runtime-only'): { p: StdioPeer; written: () => unknown[] } {
    const stdin = new PassThrough();
    const chunks: string[] = [];
    stdin.on('data', (c: Buffer) => chunks.push(c.toString()));
    const p = new StdioPeer('src-pod', stdin, logger, { noun: 'instance', interPodErrorMode: mode });
    return {
      p,
      written: () =>
        chunks
          .join('')
          .split('\n')
          .filter((l) => l !== '')
          .map((l) => JSON.parse(l) as unknown),
    };
  }

  it('answers an unknown method with -32601', async () => {
    const { p, written } = peer('all-as-pod-error');
    p.handleLine('{"jsonrpc":"2.0","id":7000,"method":"unknown_interpod_method","params":{}}');
    await expect.poll(written).toEqual([{ jsonrpc: '2.0', id: 7000, error: { code: -32601, message: 'unknown method: unknown_interpod_method' } }]);
  });

  it('answers a call without a handler with -32603', async () => {
    const { p, written } = peer('all-as-pod-error');
    p.handleLine('{"jsonrpc":"2.0","id":3000,"method":"__mcp_meta_call__","params":{"tool":"test_tool","args":null}}');
    await expect.poll(written).toEqual([{ jsonrpc: '2.0', id: 3000, error: { code: -32603, message: 'inter-pod calls not configured' } }]);
  });

  it('returns the handler result with the contract', async () => {
    const { p, written } = peer('all-as-pod-error');
    const seen: unknown[] = [];
    p.setInterPodHandlerWithContract(async (_ctx, sourcePod, tool, args, contract) => {
      seen.push({ sourcePod, tool, args, contract });
      return { result: 'handled' };
    });
    p.handleLine('{"jsonrpc":"2.0","id":5,"method":"__mcp_meta_call__","params":{"tool":"t","args":{"a":1},"contract":{"id":"c","version":"^1"}}}');
    await expect.poll(written).toEqual([{ jsonrpc: '2.0', id: 5, result: { result: 'handled' } }]);
    expect(seen).toEqual([{ sourcePod: 'src-pod', tool: 't', args: { a: 1 }, contract: { id: 'c', version: '^1' } }]);
  });

  it('maps handler errors per runtime like Go', () => {
    const router = new JsonRpcError(-32001, 'tool not found');
    const runtime = new RuntimeRpcError(-32601, 'method not found: x');
    const plain = new Error('boom');
    // Supervisor pods: only jsonrpc.Error is answered.
    expect(interPodErrorResponse('jsonrpc-only', router)).toEqual({ code: -32001, message: 'tool not found' });
    expect(interPodErrorResponse('jsonrpc-only', plain)).toBeUndefined();
    // Subprocess runtime: its own jsonRPCError keeps its code, everything else is -32000.
    expect(interPodErrorResponse('all-as-pod-error', runtime)).toEqual({ code: -32601, message: 'method not found: x' });
    expect(interPodErrorResponse('all-as-pod-error', router)).toEqual({ code: -32000, message: 'tool not found' });
    expect(interPodErrorResponse('all-as-pod-error', plain)).toEqual({ code: -32000, message: 'boom' });
    // drun runtime: only its own jsonRPCError (errors.As) is answered.
    expect(interPodErrorResponse('runtime-only', new Error('wrapped', { cause: runtime }))).toEqual({ code: -32601, message: 'method not found: x' });
    expect(interPodErrorResponse('runtime-only', router)).toBeUndefined();
  });
});

/** A ContainerBackend whose containers are bookkeeping only; exec runs the JS test pod with the container env. */
class FakeBackend implements ContainerBackend {
  readonly created: ContainerSpec[] = [];
  readonly live = new Set<string>();
  readonly calls: string[] = [];
  readonly execs = new Map<string, ChildProcess>();
  failCreate?: string;
  failStart?: string;
  private seq = 0;

  constructor(private readonly backendName = 'docker') {}

  name(): string {
    return this.backendName;
  }

  async available(): Promise<boolean> {
    return true;
  }

  async create(_ctx: Context, spec: ContainerSpec): Promise<string> {
    if (this.failCreate) throw new Error(this.failCreate);
    const id = `ctr-${++this.seq}`;
    this.created.push(spec);
    this.live.add(id);
    this.calls.push(`create ${id}`);
    return id;
  }

  async start(_ctx: Context, id: string): Promise<void> {
    this.calls.push(`start ${id}`);
    if (this.failStart) throw new Error(this.failStart);
  }

  execInteractive(id: string, cmd: string[]): ChildProcess {
    this.calls.push(`exec ${id} ${cmd.join(' ')}`);
    const spec = this.created[Number(id.slice(4)) - 1];
    const child = spawn(process.execPath, [TESTPOD], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...spec.env }, windowsHide: true });
    tracker.track(child.pid ?? 0);
    this.execs.set(id, child);
    return child;
  }

  async stop(_ctx: Context, id: string, timeoutSeconds: number): Promise<void> {
    this.calls.push(`stop ${id} ${timeoutSeconds}`);
    const child = this.execs.get(id);
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }

  async remove(_ctx: Context, id: string): Promise<void> {
    this.calls.push(`remove ${id}`);
    this.live.delete(id);
  }

  async close(): Promise<void> {
    this.calls.push('close');
  }
}

describe('DrunRuntime (fake container backend)', () => {
  // Stop always waits the full shutdown timeout (the state is "stopping" before the shutdown call, so the call is
  // refused, as in Go); the specs use 200 ms instead of the 5 s default to keep the suite fast.
  function drunSpec(name: string, overrides: Partial<PodSpec> = {}, extra: Partial<InstanceSpec> = {}): InstanceSpec {
    return instanceSpec(name, { image: 'alpine:latest', command: ['cat'], shutdownTimeout: 200, ...overrides }, { image: 'alpine:latest', ...extra });
  }

  function newDrun(backend = new FakeBackend()): { rt: DrunRuntime; backend: FakeBackend } {
    const rt = new DrunRuntime(backend, logger);
    runtimes.push(rt);
    return { rt, backend };
  }

  it('is named after the backend (TestDrunRuntime_Name)', () => {
    const { rt } = newDrun();
    expect(rt.name()).toBe('drun:docker');
  });

  it('requires a PodSpec (TestDrunRuntime_SpawnRequiresPodSpec)', async () => {
    const { rt } = newDrun();
    await expect(rt.spawn(bg, { name: 'test', resources: parseResourceLimits(undefined) })).rejects.toThrow('PodSpec is required');
  });

  it('requires an image for container backends (TestDrunRuntime_SpawnRequiresImage)', async () => {
    const { rt, backend } = newDrun();
    await expect(rt.spawn(bg, instanceSpec('test', { command: ['echo', 'hello'] }))).rejects.toThrow('pod test: image is required for docker runtime');
    expect(backend.created).toEqual([]);
  });

  it('runs without an image on the sandbox backend', async () => {
    const { rt, backend } = newDrun(new FakeBackend('sandbox'));
    const inst = await rt.spawn(bg, instanceSpec('sandbox-test', { shutdownTimeout: 200 }));
    expect(backend.created[0].image).toBe('');
    await inst.stop(bg);
  });

  it('creates, starts, serves and removes a container (TestDrunRuntime_BasicLifecycle)', async () => {
    const { rt, backend } = newDrun();
    const inst = await rt.spawn(bg, drunSpec('lifecycle-test'));
    expect(inst.id()).toMatch(/^lifecycle-test-\d+$/);
    expect(inst.name()).toBe('lifecycle-test');
    expect(inst.status().state).toBe(InstanceState.Running);
    expect(backend.created[0]).toMatchObject({
      name: inst.id(),
      image: 'alpine:latest',
      command: ['sleep', 'infinity'],
      labels: { 'mcp-meta.pod': 'lifecycle-test' },
      resources: { cpuCores: 0.5, memoryMB: 256 },
    });
    expect(((await inst.call(bg, 'ping')) as Record<string, string>).status).toBe('ok');
    await inst.stop(bg);
    expect([InstanceState.Stopped, InstanceState.Crashed]).toContain(inst.status().state);
    expect(backend.calls).toEqual(['create ctr-1', 'start ctr-1', 'exec ctr-1 cat', 'stop ctr-1 0', 'remove ctr-1']);
    expect(backend.live.size).toBe(0);
  });

  it('runs several instances (TestDrunRuntime_MultipleInstances)', async () => {
    const { rt } = newDrun();
    const instances: Instance[] = [];
    for (let i = 0; i < 3; i++) instances.push(await rt.spawn(bg, drunSpec(`multi-test-${i}`, {}, { replicaId: `replica-${i}` })));
    for (const [i, inst] of instances.entries()) {
      expect(inst.status().state).toBe(InstanceState.Running);
      expect(((await inst.call(bg, 'ping')) as Record<string, string>).replica).toBe(`replica-${i}`);
    }
    for (const inst of instances) await expect(inst.stop(bg)).resolves.toBeUndefined();
  });

  it('lets the instance env override the pod env (TestDrunRuntime_EnvironmentVariables)', async () => {
    const { rt, backend } = newDrun();
    const inst = await rt.spawn(
      bg,
      drunSpec('env-test', { env: { TEST_VAR: 'from-podspec', SHARED: 'podspec-value' } }, { env: { INSTANCE_VAR: 'from-instance', SHARED: 'instance-value' }, replicaId: 'replica-0' }),
    );
    expect(inst.status().state).toBe(InstanceState.Running);
    expect(backend.created[0].env).toEqual({ TEST_VAR: 'from-podspec', SHARED: 'instance-value', INSTANCE_VAR: 'from-instance', POD_REPLICA_ID: 'replica-0' });
    await inst.stop(bg);
  });

  it('stops every instance and closes the backend (TestDrunRuntime_Close)', async () => {
    const { rt, backend } = newDrun();
    for (let i = 0; i < 2; i++) await rt.spawn(bg, drunSpec(`close-test-${i}`));
    await expect(rt.close()).resolves.toBeUndefined();
    expect(backend.live.size).toBe(0);
    expect(backend.calls.at(-1)).toBe('close');
  });

  it('reports status (TestDrunRuntime_Status)', async () => {
    const { rt } = newDrun();
    const inst = await rt.spawn(bg, drunSpec('status-test'));
    const status = inst.status();
    expect(status.id).not.toBe('');
    expect(status.name).toBe('status-test');
    expect(status.state).toBe(InstanceState.Running);
    expect(status.startedAt.getTime()).toBeGreaterThan(0);
    expect(status.address).toBe('ctr-1');
    await inst.stop(bg);
  });

  it('does not call the handler on registration (TestDrunRuntime_SetInterPodHandler)', async () => {
    const { rt } = newDrun();
    const inst = await rt.spawn(bg, drunSpec('interpod-test'));
    let called = false;
    inst.setInterPodHandler(async () => {
      called = true;
      return { result: 'ok' };
    });
    expect(called).toBe(false);
    await inst.call(bg, 'call_external', { tool: 'test_tool' });
    await expect.poll(() => called).toBe(true);
    await inst.stop(bg);
  });

  it('leaves no container behind (TestDrunRuntime_NoLeaks)', async () => {
    const { rt, backend } = newDrun();
    for (let cycle = 0; cycle < 5; cycle++) {
      const inst = await rt.spawn(bg, drunSpec(`leak-test-${cycle}`));
      expect(inst.status().state).toBe(InstanceState.Running);
      await inst.stop(bg);
    }
    await rt.close();
    expect(backend.live.size).toBe(0);
    expect(backend.created).toHaveLength(5);
  });

  it('spawns and stops concurrently (TestDrunRuntime_ConcurrentSpawnStop)', async () => {
    const { rt, backend } = newDrun();
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, async (_, idx) => {
        const inst = await rt.spawn(bg, drunSpec(`concurrent-test-${idx}`));
        await sleep(50);
        await inst.stop(bg);
      }),
    );
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(backend.live.size).toBe(0);
  });

  it('wraps create and start failures', async () => {
    const { rt, backend } = newDrun();
    backend.failCreate = 'no such image';
    await expect(rt.spawn(bg, drunSpec('bad-create'))).rejects.toThrow('create container: no such image');
    backend.failCreate = undefined;
    backend.failStart = 'port is already allocated';
    await expect(rt.spawn(bg, drunSpec('bad-start'))).rejects.toThrow('start container: port is already allocated');
    expect(backend.calls).toEqual(['create ctr-1', 'start ctr-1', 'remove ctr-1']);
    expect(backend.live.size).toBe(0);
  });

  it('re-types pod errors as runtime JSON-RPC errors', async () => {
    const { rt } = newDrun();
    const inst = await rt.spawn(bg, drunSpec('error-test'));
    await expect(inst.call(bg, 'nope')).rejects.toThrow('JSON-RPC error -32601: method not found: nope');
    await inst.stop(bg);
  });
});

// Needs a Docker daemon and pulls alpine:latest; opt in with MCP_META_DOCKER_TESTS=1.
describe.skipIf(process.env.MCP_META_DOCKER_TESTS !== '1')('DrunRuntime (real Docker)', () => {
  it('runs a container lifecycle through the docker CLI', async () => {
    const backend = new CliContainerBackend('docker', process.env.MCP_META_CONTAINER_BIN || 'docker');
    expect(await backend.available()).toBe(true);
    const rt = new DrunRuntime(backend, logger);
    runtimes.push(rt);
    const inst = await rt.spawn(bg, instanceSpec('docker-lifecycle', { image: 'alpine:latest', command: ['cat'], shutdownTimeout: 1000 }, { image: 'alpine:latest' }));
    expect(inst.status().state).toBe(InstanceState.Running);
    await inst.stop(bg);
    expect([InstanceState.Stopped, InstanceState.Crashed]).toContain(inst.status().state);
  }, 120_000);
});
