import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@/common/context';
import { discardLogger } from '@/common/logger';
import { CodeCircularCall, CodeContractMismatch, CodeMethodNotFound, JsonRpcError, type ContractExpectation } from '@/jsonrpc/jsonrpc';
import type { PodSpec, ToolContract, ToolDef } from '@/registry/manifest';
import type { Registry } from '@/registry/registry';
import {
  Router,
  buildContractMismatchData,
  compareVersions,
  detectCircular,
  getCallStack,
  parseVersion,
  verifyContract,
  versionMatches,
  withCallStack,
} from '@/router/router';
import { Supervisor } from '@/supervisor/supervisor';

// Go: internal/router/router_test.go and router_integration_test.go.
const testPod = fileURLToPath(new URL('fixtures/testpod.mjs', import.meta.url));
const bg = () => Context.background();

const tool = (name: string, extra: Partial<ToolDef> = {}): ToolDef => ({ name, description: '', timeout: 0, ...extra });

function podSpec(name: string, tools: ToolDef[], extra: Partial<PodSpec> = {}): PodSpec {
  return {
    name,
    runtime: '',
    command: ['node', testPod],
    workdir: '',
    env: {},
    startupTimeout: 0,
    callTimeout: 30_000,
    shutdownTimeout: 0,
    preWarm: false,
    tools,
    ...extra,
  };
}

/** Go's mockRegistry: tools keyed by short name, resolved to the pod that lists them. */
class MockRegistry {
  private readonly pods = new Map<string, PodSpec>();
  private readonly tools = new Map<string, ToolDef>();

  addPodWithTool(spec: PodSpec, t: ToolDef): void {
    this.pods.set(spec.name, spec);
    this.tools.set(t.name, t);
  }

  resolveTool(toolName: string): { spec: PodSpec; tool: ToolDef } {
    const t = this.tools.get(toolName);
    if (!t) throw new JsonRpcError(CodeMethodNotFound, 'tool not found');
    for (const spec of this.pods.values()) {
      if (spec.tools.some((x) => x.name === toolName)) return { spec, tool: t };
    }
    throw new JsonRpcError(CodeMethodNotFound, 'tool not found in any pod');
  }

  getPodSpec(name: string): PodSpec | undefined {
    return this.pods.get(name);
  }

  asRegistry(): Registry {
    return this as unknown as Registry;
  }
}

const supervisors: Supervisor[] = [];
function newSupervisor(): Supervisor {
  const sup = new Supervisor(discardLogger());
  supervisors.push(sup);
  return sup;
}

afterEach(async () => {
  for (const sup of supervisors.splice(0)) await sup.shutdown(bg());
});

async function rejection(p: Promise<unknown>): Promise<JsonRpcError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(JsonRpcError);
  return err as JsonRpcError;
}

describe('version matching', () => {
  it.each<[string, string, string, boolean]>([
    ['exact match', '1.0.0', '1.0.0', true],
    ['exact match 2', '2.3.4', '2.3.4', true],
    ['exact mismatch', '1.0.0', '1.0.1', false],
    ['caret match same', '^1.0.0', '1.0.0', false],
    ['caret match minor higher', '1.2.0', '^1.0.0', true],
    ['caret match patch higher', '1.0.5', '^1.0.0', true],
    ['caret match both higher', '1.5.10', '^1.0.0', true],
    ['caret mismatch major', '2.0.0', '^1.0.0', false],
    ['caret mismatch minor lower', '1.0.0', '^1.1.0', false],
    ['caret mismatch patch lower', '1.1.0', '^1.1.1', false],
    ['tilde match same', '1.2.0', '~1.2.0', true],
    ['tilde match patch higher', '1.2.5', '~1.2.0', true],
    ['tilde mismatch minor', '1.3.0', '~1.2.0', false],
    ['tilde mismatch major', '2.2.0', '~1.2.0', false],
    ['tilde mismatch patch lower', '1.2.0', '~1.2.1', false],
    ['gte match same', '1.0.0', '>=1.0.0', true],
    ['gte match higher patch', '1.0.5', '>=1.0.0', true],
    ['gte match higher minor', '1.5.0', '>=1.0.0', true],
    ['gte match higher major', '2.0.0', '>=1.0.0', true],
    ['gte mismatch lower', '0.9.0', '>=1.0.0', false],
    ['gt match higher patch', '1.0.1', '>1.0.0', true],
    ['gt match higher minor', '1.1.0', '>1.0.0', true],
    ['gt mismatch same', '1.0.0', '>1.0.0', false],
    ['gt mismatch lower', '0.9.9', '>1.0.0', false],
    ['empty actual', '', '1.0.0', false],
    ['empty expected exact', '1.0.0', '', false],
    ['invalid actual version', 'invalid', '1.0.0', false],
    ['invalid expected version', '1.0.0', '^invalid', false],
    ['two part version', '1.0', '1.0', true],
    ['one part version', '1', '1', true],
  ])('VersionMatches: %s', (_name, actual, expected, want) => {
    expect(versionMatches(actual, expected)).toBe(want);
  });

  it.each<[string, string, string, boolean]>([
    ['exact match', '1.0.0', '1.0.0', true],
    ['exact mismatch', '1.0.0', '1.0.1', false],
    ['caret major match', '1.5.3', '^1.0.0', true],
    ['caret major mismatch', '2.0.0', '^1.0.0', false],
    ['caret minor lower', '1.0.5', '^1.1.0', false],
    ['caret patch lower same minor', '1.1.0', '^1.1.1', false],
    ['tilde patch match', '1.2.5', '~1.2.0', true],
    ['tilde minor mismatch', '1.3.0', '~1.2.0', false],
    ['gte equal', '1.0.0', '>=1.0.0', true],
    ['gte greater', '2.0.0', '>=1.0.0', true],
    ['gte less', '0.9.0', '>=1.0.0', false],
    ['gt greater', '1.0.1', '>1.0.0', true],
    ['gt equal', '1.0.0', '>1.0.0', false],
    ['gt less', '0.9.9', '>1.0.0', false],
    ['empty actual', '', '1.0.0', false],
    ['invalid actual', 'not-a-version', '1.0.0', false],
    ['invalid expected caret', '1.0.0', '^not-valid', false],
    ['invalid expected tilde', '1.0.0', '~not-valid', false],
    ['invalid expected gte', '1.0.0', '>=not-valid', false],
    ['invalid expected gt', '1.0.0', '>not-valid', false],
  ])('VersionMatches edge cases: %s', (_name, actual, expected, want) => {
    expect(versionMatches(actual, expected)).toBe(want);
  });

  it.each<[string, number[] | null]>([
    ['1.0.0', [1, 0, 0]],
    ['2.3.4', [2, 3, 4]],
    ['10.20.30', [10, 20, 30]],
    ['1.0', [1, 0, 0]],
    ['1', [1, 0, 0]],
    ['', null],
    ['a.b.c', null],
    ['1.2.3.4', null],
    ['0.0.0', [0, 0, 0]],
    ['1.2', [1, 2, 0]],
    ['1.2.x', null],
  ])('ParseVersion(%j)', (version, want) => {
    expect(parseVersion(version)).toEqual(want);
  });

  it.each<[number[], number[], number]>([
    [[1, 0, 0], [1, 0, 0], 0],
    [[1, 0, 0], [2, 0, 0], -1],
    [[2, 0, 0], [1, 0, 0], 1],
    [[1, 1, 0], [1, 0, 0], 1],
    [[1, 0, 1], [1, 0, 0], 1],
    [[1, 0, 0], [1, 1, 0], -1],
    [[1, 0, 0], [1, 0, 1], -1],
  ])('CompareVersions(%j, %j) = %d', (a, b, want) => {
    expect(compareVersions(a, b)).toBe(want);
  });
});

describe('call stack', () => {
  it('CallStack / CallStack propagation', () => {
    let ctx = bg();
    expect(getCallStack(ctx)).toEqual([]);
    ctx = withCallStack(ctx, ['pod1']);
    expect(getCallStack(ctx)).toEqual(['pod1']);
    ctx = withCallStack(ctx, ['pod1', 'pod2']);
    expect(getCallStack(ctx)).toHaveLength(2);
  });

  it.each<[string, string[], string, boolean]>([
    ['empty stack', [], 'pod1', false],
    ['not in stack', ['pod1', 'pod2'], 'pod3', false],
    ['in stack', ['pod1', 'pod2'], 'pod1', true],
    ['self reference', ['pod1'], 'pod1', true],
  ])('DetectCircular: %s', (_name, stack, podName, want) => {
    expect(detectCircular(stack, podName)).toBe(want);
  });
});

describe('contracts', () => {
  const contract = (c: Partial<ToolContract>): ToolContract => ({ id: '', version: '', ...c });
  it.each<[string, ToolDef, ContractExpectation | undefined, boolean]>([
    ['nil expectation', tool('test'), undefined, false],
    ['no contract, no expectation', tool('test'), {}, false],
    ['no contract but expected ID', tool('test'), { id: 'expected-id' }, true],
    ['matching contract ID', tool('test', { contract: contract({ id: 'test-id' }) }), { id: 'test-id' }, false],
    ['mismatching contract ID', tool('test', { contract: contract({ id: 'actual-id' }) }), { id: 'expected-id' }, true],
    ['matching schema hash', tool('test', { contract: contract({ schema_hash: 'sha256:abc123' }) }), { schema_hash: 'sha256:abc123' }, false],
    ['mismatching schema hash', tool('test', { contract: contract({ schema_hash: 'sha256:abc123' }) }), { schema_hash: 'sha256:different' }, true],
    ['matching version exact', tool('test', { contract: contract({ version: '1.0.0' }) }), { version: '1.0.0' }, false],
    ['matching version caret', tool('test', { contract: contract({ version: '1.2.3' }) }), { version: '^1.0.0' }, false],
    ['mismatching version', tool('test', { contract: contract({ version: '1.0.0' }) }), { version: '2.0.0' }, true],
  ])('VerifyContract: %s', (_name, toolDef, expectation, wantErr) => {
    if (wantErr) {
      expect(() => verifyContract(toolDef, expectation)).toThrow(JsonRpcError);
    } else {
      expect(() => verifyContract(toolDef, expectation)).not.toThrow();
    }
  });

  it('VerifyContract uses the Go messages and code', () => {
    let err: unknown;
    try {
      verifyContract(tool('test', { contract: contract({ id: 'actual-id', version: '1.0.0' }) }), { id: 'expected-id' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(JsonRpcError);
    expect((err as JsonRpcError).code).toBe(CodeContractMismatch);
    expect((err as JsonRpcError).message).toBe('contract mismatch: expected ID "expected-id", got "actual-id"');
    expect(() => verifyContract(tool('t'), { schema_hash: 'x' })).toThrow('contract mismatch: tool t has no contract defined');
  });

  it('BuildContractMismatchData', () => {
    const expect_ = { id: 'expected', version: '2.0.0' };
    const data = buildContractMismatchData(contract({ id: 'test', version: '1.0.0' }), expect_);
    expect(data).toHaveProperty('expected');
    expect(data).toHaveProperty('actual');
    expect(JSON.stringify(data)).toBe('{"actual":{"id":"test","version":"1.0.0"},"expected":{"id":"expected","version":"2.0.0"}}');
    expect(buildContractMismatchData(undefined, expect_)).not.toHaveProperty('actual');
  });
});

describe('Router', () => {
  it('warm pool manager accessors without a manager', () => {
    const r = new Router(new MockRegistry().asRegistry(), newSupervisor(), discardLogger());
    expect(r.getWarmPoolManager()).toBeUndefined();
    expect(r.getWarmPoolStatus()).toBeUndefined();
    r.setWarmPoolManager(undefined);
    expect(r.getWarmPoolManager()).toBeUndefined();
  });

  it('NewWithWarmPool with no manager', () => {
    const r = new Router(new MockRegistry().asRegistry(), newSupervisor(), discardLogger(), undefined);
    expect(r).toBeDefined();
    expect(r.getWarmPoolManager()).toBeUndefined();
  });

  it('New', () => {
    expect(new Router(new MockRegistry().asRegistry(), newSupervisor(), discardLogger())).toBeDefined();
  });

  it('CallTool: tool not found', async () => {
    const r = new Router(new MockRegistry().asRegistry(), newSupervisor(), discardLogger());
    const err = await rejection(r.callTool(bg(), 'nonexistent/tool'));
    expect(err.code).toBe(CodeMethodNotFound);
    expect(err.message).toBe('tool not found: nonexistent/tool');
  });

  it('CallTool: success against the test pod', async () => {
    const reg = new MockRegistry();
    reg.addPodWithTool(podSpec('testpod', [tool('echo', { description: 'Echo tool' })], { shutdownTimeout: 5000 }), tool('echo', { description: 'Echo tool' }));
    const r = new Router(reg.asRegistry(), newSupervisor(), discardLogger());
    const [ctx, cancel] = bg().withTimeout(30_000);
    try {
      const result = (await r.callTool(ctx, 'echo', { message: 'hello' })) as Record<string, unknown>;
      expect(result).toBeTypeOf('object');
      expect(result.message).toBe('hello');
      expect(result).toHaveProperty('handled_by');
    } finally {
      cancel();
    }
  }, 30_000);

  it('CallTool: multiple calls', async () => {
    const before = process.memoryUsage().heapUsed;
    const reg = new MockRegistry();
    reg.addPodWithTool(podSpec('testpod', [tool('echo')]), tool('echo'));
    const r = new Router(reg.asRegistry(), newSupervisor(), discardLogger());
    for (let i = 0; i < 5; i++) {
      const [ctx, cancel] = bg().withTimeout(30_000);
      try {
        expect(await r.callTool(ctx, 'echo', { index: i })).toMatchObject({ index: i });
      } finally {
        cancel();
      }
    }
    expect(process.memoryUsage().heapUsed).toBeLessThan(before + 50 * 1024 * 1024);
  }, 30_000);

  it('InternalCall: tool not found', async () => {
    const r = new Router(new MockRegistry().asRegistry(), newSupervisor(), discardLogger());
    const err = await rejection(r.internalCall(bg(), 'source', 'nonexistent/tool'));
    expect(err.code).toBe(CodeMethodNotFound);
  });

  it('InternalCall: circular detection', async () => {
    const reg = new MockRegistry();
    reg.addPodWithTool(podSpec('pod-a', [tool('ping')]), tool('ping'));
    const r = new Router(reg.asRegistry(), newSupervisor(), discardLogger());
    const err = await rejection(r.internalCall(withCallStack(bg(), ['pod-a']), 'pod-a', 'ping'));
    expect(err.code).toBe(CodeCircularCall);
    expect(err.message).toBe('circular call detected: [pod-a] -> pod-a');
  });

  it('InternalCallWithContract: matching contract succeeds', async () => {
    const reg = new MockRegistry();
    reg.addPodWithTool(podSpec('testpod', [tool('echo')]), tool('echo', { contract: { id: 'echo-contract', version: '1.0.0' } }));
    const r = new Router(reg.asRegistry(), newSupervisor(), discardLogger());
    const [ctx, cancel] = bg().withTimeout(30_000);
    try {
      await expect(r.internalCallWithContract(ctx, 'source-pod', 'echo', { message: 'hello' }, { id: 'echo-contract', version: '1.0.0' })).resolves.toMatchObject({
        message: 'hello',
      });
    } finally {
      cancel();
    }
  }, 30_000);

  it('InternalCallWithContract: contract mismatch', async () => {
    const reg = new MockRegistry();
    reg.addPodWithTool(podSpec('testpod', [tool('echo')]), tool('echo', { contract: { id: 'echo-contract', version: '1.0.0' } }));
    const r = new Router(reg.asRegistry(), newSupervisor(), discardLogger());
    const err = await rejection(r.internalCallWithContract(bg(), 'source-pod', 'echo', undefined, { id: 'wrong-contract', version: '1.0.0' }));
    expect(err.code).toBe(CodeContractMismatch);
    expect(err.data).toEqual({ actual: { id: 'echo-contract', version: '1.0.0' }, expected: { id: 'wrong-contract', version: '1.0.0' } });
  });

  it('InternalCallWithContract: tool without a contract', async () => {
    const reg = new MockRegistry();
    reg.addPodWithTool(podSpec('testpod', [tool('echo')]), tool('echo'));
    const r = new Router(reg.asRegistry(), newSupervisor(), discardLogger());
    const err = await rejection(r.internalCallWithContract(bg(), 'source-pod', 'echo', undefined, { id: 'some-contract', version: '1.0.0' }));
    expect(err.code).toBe(CodeContractMismatch);
  });

  it('InternalCall: success', async () => {
    const reg = new MockRegistry();
    reg.addPodWithTool(podSpec('testpod', [tool('echo')]), tool('echo'));
    const r = new Router(reg.asRegistry(), newSupervisor(), discardLogger());
    const [ctx, cancel] = bg().withTimeout(30_000);
    try {
      await expect(r.internalCall(ctx, 'source-pod', 'echo', { message: 'internal call' })).resolves.toMatchObject({ message: 'internal call' });
    } finally {
      cancel();
    }
  }, 30_000);

  it('CallTool: timeout', async () => {
    const reg = new MockRegistry();
    reg.addPodWithTool(podSpec('testpod', [tool('slow')], { callTimeout: 1000 }), tool('slow', { timeout: 100 }));
    const r = new Router(reg.asRegistry(), newSupervisor(), discardLogger());
    const [ctx, cancel] = bg().withTimeout(50);
    try {
      // The test pod's "slow" takes 100 ms, longer than the 50 ms deadline (Go only logs the outcome).
      const err = await rejection(r.callTool(ctx, 'slow', { delay_ms: 5000 }));
      expect(err.message).toMatch(/timed out|deadline/);
    } finally {
      cancel();
    }
  }, 30_000);
});
