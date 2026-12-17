import { afterEach, describe, expect, it } from 'vitest';
import { AgentIndex } from '@/a2a/agent-index';
import { A2AHandler, withTenantId } from '@/a2a/handler';
import { MemoryTaskStore, TransitionError, defaultTaskStoreConfig, isValidTransition } from '@/a2a/taskstore';
import { TaskState, isTerminal, type Task } from '@/a2a/types';
import { Context } from '@/common/context';
import { discardLogger } from '@/common/logger';
import { CodeInternalError, CodeInvalidParams, CodeMethodNotFound, CodePodCrashed, JsonRpcError, type Request } from '@/jsonrpc/jsonrpc';
import type { PodSpec } from '@/registry/manifest';
import type { Registry } from '@/registry/registry';
import { getContextId, type Router } from '@/router/router';

// Go: internal/a2a/taskstore_test.go, agent_index_test.go and handler_test.go.
const stores: MemoryTaskStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
});

function newStore(ttl = 100, cleanupInterval = 50): MemoryTaskStore {
  const s = new MemoryTaskStore({ ttl, cleanupInterval });
  stores.push(s);
  return s;
}

const task = (id: string, state: TaskState, contextId = ''): Task => ({ id, contextId, status: { state, timestamp: '' } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('MemoryTaskStore', () => {
  it('create and get', () => {
    const s = newStore();
    s.create(task('task-1', TaskState.Submitted, 'ctx-1'));
    const got = s.get('task-1');
    expect(got.id).toBe('task-1');
    expect(got.status.state).toBe(TaskState.Submitted);
    expect(got.status.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it('create: duplicate id', () => {
    const s = newStore();
    s.create(task('dup', TaskState.Submitted));
    expect(() => s.create(task('dup', TaskState.Submitted))).toThrow('task store: task dup already exists');
  });

  it('create: empty id', () => {
    expect(() => newStore().create(task('', TaskState.Submitted))).toThrow('task store: task id is required');
  });

  it('get: not found', () => {
    expect(() => newStore().get('nonexistent')).toThrow('task store: task nonexistent not found');
  });

  it.each<[TaskState, TaskState]>([
    [TaskState.Submitted, TaskState.Working],
    [TaskState.Submitted, TaskState.Failed],
    [TaskState.Submitted, TaskState.Canceled],
    [TaskState.Working, TaskState.Completed],
    [TaskState.Working, TaskState.Failed],
    [TaskState.Working, TaskState.Canceled],
    [TaskState.Working, TaskState.InputRequired],
    [TaskState.InputRequired, TaskState.Working],
    [TaskState.InputRequired, TaskState.Failed],
    [TaskState.InputRequired, TaskState.Canceled],
  ])('valid transition %s→%s', (from, to) => {
    const s = newStore();
    s.create(task('t', from));
    s.update('t', (t) => {
      t.status.state = to;
    });
    expect(s.get('t').status.state).toBe(to);
    expect(isValidTransition(from, to)).toBe(true);
  });

  it.each<[TaskState, TaskState]>([
    [TaskState.Submitted, TaskState.Completed],
    [TaskState.Submitted, TaskState.InputRequired],
    [TaskState.Completed, TaskState.Working],
    [TaskState.Completed, TaskState.Failed],
    [TaskState.Failed, TaskState.Working],
    [TaskState.Canceled, TaskState.Working],
    [TaskState.Working, TaskState.Submitted],
  ])('invalid transition %s→%s is rolled back', (from, to) => {
    const s = newStore();
    s.create(task('t', from));
    let err: unknown;
    try {
      s.update('t', (t) => {
        t.status.state = to;
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TransitionError);
    expect((err as TransitionError).from).toBe(from);
    expect((err as TransitionError).to).toBe(to);
    expect((err as TransitionError).message).toBe(`task store: invalid transition ${from}→${to} for task t`);
    expect(s.get('t').status.state).toBe(from);
  });

  it('update: not found', () => {
    expect(() => newStore().update('nonexistent', () => undefined)).toThrow('task store: task nonexistent not found');
  });

  it('update: fn error is returned as is', () => {
    const s = newStore();
    s.create(task('t', TaskState.Submitted));
    expect(() =>
      s.update('t', () => {
        throw new Error('application error');
      }),
    ).toThrow(/^application error$/);
  });

  it('list by context', () => {
    const s = newStore();
    s.create(task('t1', TaskState.Submitted, 'ctx-A'));
    s.create(task('t2', TaskState.Working, 'ctx-A'));
    s.create(task('t3', TaskState.Submitted, 'ctx-B'));
    expect(s.listByContext('ctx-A')).toHaveLength(2);
    expect(s.listByContext('ctx-B')).toHaveLength(1);
    expect(s.listByContext('ctx-C') ?? []).toHaveLength(0);
  });

  it('delete', () => {
    const s = newStore();
    s.create(task('t1', TaskState.Submitted));
    s.delete('t1');
    expect(() => s.get('t1')).toThrow();
    expect(() => s.delete('nonexistent')).toThrow('task store: task nonexistent not found');
  });

  it('TTL eviction removes only terminal tasks', async () => {
    const s = newStore(50, 20);
    s.create(task('t1', TaskState.Submitted));
    s.update('t1', (t) => {
      t.status.state = TaskState.Working;
    });
    s.update('t1', (t) => {
      t.status.state = TaskState.Completed;
    });
    s.create(task('t2', TaskState.Submitted));
    await sleep(100);
    expect(() => s.get('t1')).toThrow();
    expect(() => s.get('t2')).not.toThrow();
  });

  it('concurrent access', async () => {
    const s = newStore();
    s.create(task('t1', TaskState.Submitted));
    const errors: unknown[] = [];
    await Promise.all([
      ...Array.from({ length: 50 }, async () => {
        try {
          s.get('t1');
        } catch (err) {
          errors.push(err);
        }
      }),
      ...Array.from({ length: 10 }, async () => {
        s.update('t1', (t) => {
          if (t.status.state === TaskState.Submitted) t.status.state = TaskState.Working;
        });
      }),
    ]);
    expect(errors).toEqual([]);
    expect(s.get('t1').status.state).toBe(TaskState.Working);
  });

  it.each<[TaskState, boolean]>([
    [TaskState.Submitted, false],
    [TaskState.Working, false],
    [TaskState.InputRequired, false],
    [TaskState.Completed, true],
    [TaskState.Failed, true],
    [TaskState.Canceled, true],
  ])('IsTerminal(%s) = %s', (state, terminal) => {
    expect(isTerminal(state)).toBe(terminal);
  });

  it('defaults and cost ledger', () => {
    expect(defaultTaskStoreConfig()).toEqual({ ttl: 3_600_000, cleanupInterval: 300_000 });
    const s = newStore();
    s.recordCost('', 'pod.tool', 'pod', 5);
    expect(s.getCost('')).toBeUndefined();
    s.recordCost('ctx', 'pod.a', 'pod', 5);
    s.recordCost('ctx', 'pod.b', 'pod', 7);
    expect(s.getCost('ctx')?.total_stroops).toBe(12);
    s.setContextTenant('ctx', 'tenant-1');
    expect(s.getContextTenant('ctx')).toBe('tenant-1');
    expect(s.getContextTenant('other')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Agent index
// ---------------------------------------------------------------------------

function spec(name: string, extra: Partial<PodSpec>): PodSpec {
  return {
    name,
    runtime: '',
    command: ['x'],
    workdir: '',
    env: {},
    startupTimeout: 0,
    callTimeout: 0,
    shutdownTimeout: 0,
    preWarm: false,
    tools: [],
    ...extra,
  };
}

function testPodSpec(): PodSpec {
  return spec('research-agent', {
    agentCard: {
      name: 'Research Agent',
      description: 'Performs web research',
      version: '1.0.0',
      provider: { organization: 'TestOrg' },
      capabilities: { streaming: true, pushNotifications: false },
      authentication: { schemes: [{ scheme: 'bearer', bearerFormat: 'JWT' }] },
      defaultInputModes: ['text'],
      defaultOutputModes: ['text'],
    },
    skills: [
      { id: 'web-research', name: 'Web Research', description: 'Search the web', tags: ['research'], examples: ['Find papers on Go'], mapToTools: ['web_search'] },
      { id: 'pdf-extraction', name: 'PDF Extraction', description: 'Extract PDF content', tags: ['pdf'], mapToTools: ['pdf_read'] },
    ],
  });
}

const mockRegistry = (agentPods: PodSpec[]): Registry => ({ allAgentPods: () => agentPods }) as unknown as Registry;

describe('AgentIndex', () => {
  it('builds from the registry', () => {
    expect(new AgentIndex(mockRegistry([testPodSpec()])).hasAgents()).toBe(true);
  });

  it.each<[string, string, string | undefined]>([
    ['valid skill', 'web-research', 'research-agent.web_search'],
    ['valid skill 2', 'pdf-extraction', 'research-agent.pdf_read'],
    ['unknown skill', 'nonexistent', undefined],
  ])('ResolveSkill: %s', (_name, skillID, wantFQN) => {
    const idx = new AgentIndex(mockRegistry([testPodSpec()]));
    if (wantFQN === undefined) expect(() => idx.resolveSkill(skillID)).toThrow(`skill not found: ${skillID}`);
    else expect(idx.resolveSkill(skillID)).toBe(wantFQN);
  });

  it('GetCard', () => {
    const idx = new AgentIndex(mockRegistry([testPodSpec()]));
    const card = idx.getCard('research-agent');
    expect(card).toBeDefined();
    expect(card!.name).toBe('Research Agent');
    expect(card!.description).toBe('Performs web research');
    expect(card!.version).toBe('1.0.0');
    expect(card!.provider?.organization).toBe('TestOrg');
    expect(card!.capabilities?.streaming).toBe(true);
    expect(card!.authentication?.schemes).toHaveLength(1);
    expect(card!.skills).toHaveLength(2);
    expect(card!.defaultInputModes).toEqual(['text']);
    expect(idx.getCard('nonexistent')).toBeUndefined();
  });

  it('CompositeCard merges skills and capabilities', () => {
    const pod2 = spec('code-agent', {
      agentCard: { name: 'Code Agent', description: 'Writes code', version: '2.0.0', capabilities: { streaming: false, pushNotifications: true } },
      skills: [{ id: 'code-gen', name: 'Code Generation', description: 'Generate code', mapToTools: ['generate'] }],
    });
    const card = new AgentIndex(mockRegistry([testPodSpec(), pod2])).compositeCard('http://localhost:3000');
    expect(card).toBeDefined();
    expect(card!.url).toBe('http://localhost:3000');
    expect(card!.name).toBe('MCP-Meta Agent');
    expect(card!.skills).toHaveLength(3);
    expect(card!.capabilities?.streaming).toBe(true);
    expect(card!.capabilities?.pushNotifications).toBe(true);
  });

  it('CompositeCard with no agents', () => {
    const idx = new AgentIndex(mockRegistry([]));
    expect(idx.compositeCard('http://localhost:3000')).toBeUndefined();
    expect(idx.hasAgents()).toBe(false);
  });

  it('a skill with several tools resolves to the first', () => {
    const multi = spec('multi-tool-agent', {
      agentCard: { name: 'Multi-Tool Agent', description: 'Agent with multi-tool skill' },
      skills: [{ id: 'full-research', name: 'Full Research', description: 'Multi-step research', mapToTools: ['web_search', 'web_read', 'summarize'] }],
    });
    expect(new AgentIndex(mockRegistry([multi])).resolveSkill('full-research')).toBe('multi-tool-agent.web_search');
  });
});

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

interface CapturingRouter {
  router: Router;
  ctxs: Context[];
}

function mockRouter(result: unknown, err?: Error): CapturingRouter {
  const ctxs: Context[] = [];
  const router = {
    callTool: async (ctx: Context) => {
      ctxs.push(ctx);
      if (err) throw err;
      return result;
    },
  } as unknown as Router;
  return { router, ctxs };
}

function newTestHandler(result: unknown, err?: Error): { h: A2AHandler; store: MemoryTaskStore; ctxs: Context[] } {
  const store = new MemoryTaskStore(defaultTaskStoreConfig());
  stores.push(store);
  const { router, ctxs } = mockRouter(result, err);
  const h = new A2AHandler(store, router, new AgentIndex(mockRegistry([testPodSpec()])), discardLogger());
  return { h, store, ctxs };
}

const rpc = (method: string, params: unknown, id = 1): Request => ({ jsonrpc: '2.0', id, method, params });
const bg = Context.background();
type TaskJSON = { id: string; contextId: string; status: { state: string; message?: unknown }; artifacts?: unknown[]; history?: unknown[] };

describe('A2AHandler', () => {
  it('message/send: success', async () => {
    const { h } = newTestHandler({ results: ['found stuff'] });
    const resp = await h.handle(
      bg,
      rpc('message/send', {
        message: { role: 'user', parts: [{ kind: 'text', text: 'search for Go patterns' }] },
        metadata: { skillId: 'web-research' },
        contextId: 'ctx-test',
      }),
    );
    expect(resp.error).toBeUndefined();
    const t = resp.result as TaskJSON;
    expect(t.id).not.toBe('');
    expect(t.contextId).toBe('ctx-test');
    expect(t.status.state).toBe(TaskState.Completed);
    expect(t.artifacts?.length).toBeGreaterThan(0);
    expect(t.artifacts?.[0]).toMatchObject({ name: 'result', parts: [{ kind: 'text', text: '{"results":["found stuff"]}' }] });
    expect(t.history?.length).toBeGreaterThan(0);
  });

  it('message/send: tool failure marks the task failed', async () => {
    const { h } = newTestHandler(undefined, new JsonRpcError(CodePodCrashed, 'pod crashed'));
    const resp = await h.handle(
      bg,
      rpc('message/send', { message: { role: 'user', parts: [{ kind: 'text', text: 'do something' }] }, metadata: { skillId: 'web-research' } }),
    );
    expect(resp.error).toBeUndefined();
    const t = resp.result as TaskJSON;
    expect(t.status.state).toBe(TaskState.Failed);
    expect(t.status.message).toEqual({ role: 'agent', parts: [{ kind: 'text', text: 'pod crashed' }] });
  });

  it('message/send: generates a context id', async () => {
    const { h } = newTestHandler({});
    const resp = await h.handle(bg, rpc('message/send', { message: { role: 'user', parts: [{ kind: 'text', text: 'hello' }] }, metadata: { skillId: 'web-research' } }));
    expect((resp.result as TaskJSON).contextId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('message/send: empty parts', async () => {
    const { h } = newTestHandler({});
    const resp = await h.handle(bg, rpc('message/send', { message: { role: 'user', parts: [] }, metadata: { skillId: 'web-research' } }));
    expect(resp.error).toEqual({ code: CodeInvalidParams, message: 'message must have at least one part' });
  });

  it('message/send: unknown skill falls back to inference', async () => {
    const { h } = newTestHandler({});
    const resp = await h.handle(bg, rpc('message/send', { message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] }, metadata: { skillId: 'nonexistent-skill' } }));
    expect(resp.error).toBeUndefined();
  });

  it('tasks/get', async () => {
    const { h, store } = newTestHandler({});
    store.create(task('task-123', TaskState.Working, 'ctx-1'));
    const resp = await h.handle(bg, rpc('tasks/get', { id: 'task-123' }, 2));
    expect(resp.error).toBeUndefined();
    const t = resp.result as TaskJSON;
    expect(t.id).toBe('task-123');
    expect(t.status.state).toBe(TaskState.Working);
  });

  it('tasks/get: not found', async () => {
    const { h } = newTestHandler({});
    const resp = await h.handle(bg, rpc('tasks/get', { id: 'nonexistent' }, 2));
    expect(resp.error).toEqual({ code: CodeInternalError, message: 'task not found: task store: task nonexistent not found' });
  });

  it('tasks/get: another tenant cannot read the task', async () => {
    const { h, store } = newTestHandler({});
    store.create(task('task-t', TaskState.Working, 'ctx-t'));
    store.setContextTenant('ctx-t', 'tenant-a');
    const resp = await h.handle(withTenantId(bg, 'tenant-b'), rpc('tasks/get', { id: 'task-t' }));
    expect(resp.error).toEqual({ code: CodeInvalidParams, message: 'task not found' });
    const own = await h.handle(withTenantId(bg, 'tenant-a'), rpc('tasks/get', { id: 'task-t' }));
    expect(own.error).toBeUndefined();
  });

  it('tasks/cancel', async () => {
    const { h, store } = newTestHandler({});
    store.create(task('task-cancel', TaskState.Working));
    const resp = await h.handle(bg, rpc('tasks/cancel', { id: 'task-cancel' }, 3));
    expect(resp.error).toBeUndefined();
    expect((resp.result as TaskJSON).status.state).toBe(TaskState.Canceled);
  });

  it('message/send: the context id reaches the router', async () => {
    const { h, ctxs } = newTestHandler({});
    await h.handle(
      bg,
      rpc('message/send', {
        message: { role: 'user', parts: [{ kind: 'text', text: 'test' }] },
        metadata: { skillId: 'web-research' },
        contextId: 'ctx-propagation-test',
      }),
    );
    expect(ctxs).toHaveLength(1);
    expect(getContextId(ctxs[0])).toBe('ctx-propagation-test');
  });

  it('unknown method', async () => {
    const { h } = newTestHandler({});
    const resp = await h.handle(bg, rpc('unknown/method', {}));
    expect(resp.error?.code).toBe(CodeMethodNotFound);
    expect(resp.error?.message).toBe('unknown method: unknown/method');
  });
});
