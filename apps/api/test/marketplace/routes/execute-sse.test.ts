import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeError } from '@/marketplace/common/py';
import { TaskRecords } from '@/marketplace/store/task-records';
import { a2aError, a2aReply, a2aText, bodyOf, seedTask } from '@test/marketplace/routes/helpers';
import { createMarketplaceApp, type Harness, postJson, sseEvents } from '@test/marketplace/support/app';

/**
 * New tests (no Python original): the SSE event sequences of
 * GET /api/execute/:task_id and GET /api/execute-team/:task_id
 * (hire.controller.ts / team.controller.ts) against `execute` and
 * `execute_team` in api/server.py:1391-1524 and 2842-2921: event types,
 * messages, data, and the task status written. mcp-meta is faked at
 * http://mcp.test (`/a2a` for message/send, `/a2a/stream` for debates).
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

type Event = Record<string, unknown>;

const pairs = (events: Event[]) => events.map((e) => [e.type, e.message]);

/** The `fields` of every `_update_task` call, in order. */
function trackUpdates(harness: Harness): Record<string, unknown>[] {
  const writes: Record<string, unknown>[] = [];
  const records = harness.app.get(TaskRecords);
  const original = records.update.bind(records);
  vi.spyOn(records, 'update').mockImplementation(async (taskId, fields) => {
    writes.push(fields);
    return original(taskId, fields);
  });
  return writes;
}

/** An SSE body from mcp-meta's `/a2a/stream`. */
function stream(lines: string[]): Response {
  return new Response(`${lines.join('\n')}\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('GET /api/execute/:task_id: single agent (message/send)', () => {
  it('streams log → tool_call → complete and stores the result', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'task-1', { task: 'research stellar', agent_handle: 'research-agent', status: 'pending', result: null });
    const writes = trackUpdates(h);
    let sent: RequestInit | undefined;
    h.chain.http.on('POST', 'http://mcp.test/a2a', (_, init) => {
      sent = init;
      return a2aReply({ id: 'a2a-9', contextId: 'ctx-9', texts: ['Part one', 'Part two'] });
    });

    const resp = await h.request('/api/execute/task-1', { headers });
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    const events = await sseEvents(resp);
    expect(pairs(events)).toEqual([
      ['log', 'Sending to A2A'],
      ['tool_call', 'A2A task: a2a-9'],
      ['complete', 'Execution complete'],
    ]);
    expect(events[0]).not.toHaveProperty('data');
    expect(events[1]).not.toHaveProperty('data');
    expect(events[2]?.data).toEqual({ output_preview: 'Part one\n\nPart two' });
    for (const event of events) expect(event.timestamp).toMatch(/^\d{2}:\d{2}:\d{2}$/);

    // send_a2a_message(task["task"], context_id=task_id, skill_id=agent_handle)
    expect(bodyOf(sent as RequestInit)).toMatchObject({
      jsonrpc: '2.0',
      method: 'message/send',
      params: { contextId: 'task-1', metadata: { skillId: 'research-agent' } },
    });
    expect(a2aText(sent as RequestInit)).toBe('research stellar');

    expect(writes).toEqual([
      { status: 'running' },
      { status: 'complete', context_id: 'ctx-9', result: { final_response: 'Part one\n\nPart two', called_tools: ['a2a'] } },
    ]);
    expect(await h.app.get(TaskRecords).load('task-1')).toMatchObject({
      status: 'complete',
      context_id: 'ctx-9',
      result: { final_response: 'Part one\n\nPart two', called_tools: ['a2a'] },
    });
  });

  it('frames each event as Python json.dumps did', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'task-raw', { task: 't', agent_handle: 'a' });
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => a2aReply({ texts: ['ok'] }));
    const text = await (await h.request('/api/execute/task-raw', { headers })).text();
    expect(text).toMatch(/^data: \{"type": "log", "timestamp": "\d\d:\d\d:\d\d", "message": "Sending to A2A"\}\n\n/);
    expect(text).toMatch(/data: \{"type": "complete", "timestamp": "\d\d:\d\d:\d\d", "message": "Execution complete", "data": \{"output_preview": "ok"\}\}\n\n$/);
  });

  it('truncates output_preview to 200 characters', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'task-long', { task: 't', agent_handle: 'a' });
    const output = 'x'.repeat(250);
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => a2aReply({ texts: [output] }));
    const events = await sseEvents(await h.request('/api/execute/task-long', { headers }));
    expect(events[2]?.data).toEqual({ output_preview: 'x'.repeat(200) });
    expect(await h.app.get(TaskRecords).load('task-long')).toMatchObject({ result: { final_response: output } });
  });

  it('stores the task id as context_id when mcp-meta returns none', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'task-ctx', { task: 't', agent_handle: 'a' });
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => a2aReply({ contextId: null, texts: ['ok'] }));
    await sseEvents(await h.request('/api/execute/task-ctx', { headers }));
    expect(await h.app.get(TaskRecords).load('task-ctx')).toMatchObject({ status: 'complete', context_id: 'task-ctx' });
  });

  it('sends no skillId when the task has no agent handle', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'task-noskill', { task: 't', agent_handle: '' });
    let sent: RequestInit | undefined;
    h.chain.http.on('POST', 'http://mcp.test/a2a', (_, init) => {
      sent = init;
      return a2aReply({ texts: ['ok'] });
    });
    await sseEvents(await h.request('/api/execute/task-noskill', { headers }));
    const params = bodyOf(sent as RequestInit).params as Record<string, unknown>;
    expect(params.contextId).toBe('task-noskill');
    expect(params).not.toHaveProperty('metadata');
  });

  it('ends with an error and marks the task failed when A2A returns no output', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'task-empty', { task: 't', agent_handle: 'a' });
    const writes = trackUpdates(h);
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => a2aReply({ id: 'a2a-2', state: 'failed', texts: [] }));
    const events = await sseEvents(await h.request('/api/execute/task-empty', { headers }));
    expect(pairs(events)).toEqual([
      ['log', 'Sending to A2A'],
      ['tool_call', 'A2A task: a2a-2'],
      ['error', 'A2A returned no output (status: failed)'],
    ]);
    expect(writes).toEqual([{ status: 'running' }, { status: 'failed' }]);
  });

  it('reports an A2A error as "<ExceptionType>: <message>" and marks the task failed', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'task-err', { task: 't', agent_handle: 'a' });
    const writes = trackUpdates(h);
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => a2aError('boom'));
    const events = await sseEvents(await h.request('/api/execute/task-err', { headers }));
    expect(pairs(events)).toEqual([
      ['log', 'Sending to A2A'],
      ['error', 'RuntimeError: A2A error: boom'],
    ]);
    expect(writes).toEqual([{ status: 'running' }, { status: 'failed' }]);
  });

  it('reports a failure while storing the result through the same error path', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'task-db', { task: 't', agent_handle: 'a' });
    const records = h.app.get(TaskRecords);
    const original = records.update.bind(records);
    const writes: Record<string, unknown>[] = [];
    vi.spyOn(records, 'update').mockImplementation(async (taskId, fields) => {
      writes.push(fields);
      if (fields.status === 'complete') throw new RuntimeError('db down');
      return original(taskId, fields);
    });
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => a2aReply({ id: 'a2a-3', texts: ['ok'] }));
    const events = await sseEvents(await h.request('/api/execute/task-db', { headers }));
    expect(pairs(events)).toEqual([
      ['log', 'Sending to A2A'],
      ['tool_call', 'A2A task: a2a-3'],
      ['error', 'RuntimeError: db down'],
    ]);
    expect(writes.map((w) => w.status)).toEqual(['running', 'complete', 'failed']);
  });

  // httpx's raise_for_status() message (research_agent/mcp_client.py:96, httpx 0.28), which
  // execute streams as "HTTPStatusError: <message>" (api/server.py:1513).
  it('reports an mcp-meta 5xx with the httpx message', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'task-500', { task: 't', agent_handle: 'a' });
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => new Response('oops', { status: 500, statusText: 'Internal Server Error' }));
    const events = await sseEvents(await h.request('/api/execute/task-500', { headers }));
    expect(events[1]).toMatchObject({
      type: 'error',
      message:
        "HTTPStatusError: Server error '500 Internal Server Error' for url 'http://mcp.test/a2a'\n" +
        'For more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/500',
    });
  });

  it('answers 404 before streaming for an unknown task or another wallet', async () => {
    h = await createMarketplaceApp();
    await seedTask(h, 'task-owned', { task: 't', agent_handle: 'a' });
    const stranger = { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` };
    for (const path of ['/api/execute/nope', '/api/execute/task-owned']) {
      const resp = await h.request(path, { headers: stranger });
      expect(resp.status).toBe(404);
      expect(await resp.json()).toEqual({ detail: 'Task not found or access denied' });
    }
  });
});

describe('GET /api/execute/:task_id: adr-debate (streaming A2A)', () => {
  it('forwards progress events, then completes and stores the joined artifact text', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'debate-1', { task: 'Postgres or Mongo?', agent_handle: 'adr-debate' });
    const writes = trackUpdates(h);
    let sent: RequestInit | undefined;
    h.chain.http.on('POST', 'http://mcp.test/a2a/stream', (_, init) => {
      sent = init;
      return stream([
        'event: progress',
        'data: {"round": 1, "agent": "pro"}',
        '',
        'event: step',
        'data: {"ignored": true}',
        '',
        'event: progress',
        'data: {}',
        '',
        'event: result',
        'data: {"contextId": "ctx-d", "artifacts": [{"parts": [{"text": "ADR part 1"}, {"kind": "data"}]}, {"parts": [{"text": "ADR part 2"}]}]}',
        '',
      ]);
    });

    const events = await sseEvents(await h.request('/api/execute/debate-1', { headers }));
    expect(pairs(events)).toEqual([
      ['log', 'Sending to A2A'],
      ['progress', ''],
      ['progress', ''],
      ['complete', 'Execution complete'],
    ]);
    expect(events[1]?.data).toEqual({ round: 1, agent: 'pro' });
    expect(events[2]).not.toHaveProperty('data'); // `if data:` drops an empty dict
    expect(events[3]).not.toHaveProperty('data');

    expect(bodyOf(sent as RequestInit)).toEqual({
      message: { role: 'user', parts: [{ kind: 'text', text: 'Postgres or Mongo?' }] },
      contextId: 'debate-1',
      metadata: { skillId: 'adr-debate' },
    });
    expect(writes).toEqual([
      { status: 'running' },
      { status: 'complete', context_id: 'ctx-d', result: { final_response: 'ADR part 1\n\nADR part 2', called_tools: ['a2a'] } },
    ]);
  });

  it('stores the task id as context_id when the result has none', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'debate-ctx', { task: 'q', agent_handle: 'adr-debate' });
    h.chain.http.on('POST', 'http://mcp.test/a2a/stream', () =>
      stream(['event: result', 'data: {"artifacts": [{"parts": [{"text": "ADR"}]}]}', '']),
    );
    await sseEvents(await h.request('/api/execute/debate-ctx', { headers }));
    expect(await h.app.get(TaskRecords).load('debate-ctx')).toMatchObject({ status: 'complete', context_id: 'debate-ctx' });
  });

  it('stops at an error event with str(data) and marks the task failed', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'debate-err', { task: 'q', agent_handle: 'adr-debate' });
    const writes = trackUpdates(h);
    h.chain.http.on('POST', 'http://mcp.test/a2a/stream', () =>
      stream([
        'event: error',
        'data: {"error": "moderator down"}',
        '',
        'event: result',
        'data: {"artifacts": [{"parts": [{"text": "late"}]}]}',
        '',
      ]),
    );
    const events = await sseEvents(await h.request('/api/execute/debate-err', { headers }));
    expect(pairs(events)).toEqual([
      ['log', 'Sending to A2A'],
      ['error', "{'error': 'moderator down'}"],
    ]);
    expect(writes).toEqual([{ status: 'running' }, { status: 'failed' }]);
  });

  it('fails with "A2A returned no output" when the result has no text', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'debate-empty', { task: 'q', agent_handle: 'adr-debate' });
    const writes = trackUpdates(h);
    h.chain.http.on('POST', 'http://mcp.test/a2a/stream', () =>
      stream(['event: result', 'data: {"contextId": "c", "artifacts": [{"parts": [{"text": ""}]}]}', '']),
    );
    const events = await sseEvents(await h.request('/api/execute/debate-empty', { headers }));
    expect(pairs(events)).toEqual([
      ['log', 'Sending to A2A'],
      ['error', 'A2A returned no output'],
    ]);
    expect(writes).toEqual([{ status: 'running' }, { status: 'failed' }]);
  });

  it('fails with "No result from streaming A2A" when the stream ends without a result', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'debate-none', { task: 'q', agent_handle: 'adr-debate' });
    const writes = trackUpdates(h);
    h.chain.http.on('POST', 'http://mcp.test/a2a/stream', () => stream(['event: progress', 'data: {"round": 1}', '']));
    const events = await sseEvents(await h.request('/api/execute/debate-none', { headers }));
    expect(pairs(events)).toEqual([
      ['log', 'Sending to A2A'],
      ['progress', ''],
      ['error', 'No result from streaming A2A'],
    ]);
    expect(writes).toEqual([{ status: 'running' }, { status: 'failed' }]);
  });

  it('turns a stream failure into an error event with str({"error": ...})', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'debate-500', { task: 'q', agent_handle: 'adr-debate' });
    const writes = trackUpdates(h);
    h.chain.http.on('POST', 'http://mcp.test/a2a/stream', () => new Response('x', { status: 502, statusText: 'Bad Gateway' }));
    const events = await sseEvents(await h.request('/api/execute/debate-500', { headers }));
    expect(events).toHaveLength(2);
    expect(events[1]?.type).toBe('error');
    expect(String(events[1]?.message)).toMatch(/^\{'error': .*Server error '502 Bad Gateway' for url 'http:\/\/mcp\.test\/a2a\/stream'/);
    expect(writes).toEqual([{ status: 'running' }, { status: 'failed' }]);
  });
});

const TEAM = [
  { handle: 'search-v2', public_key: 'G1', capabilities: ['WEB_SEARCH'] },
  { handle: 'synth', public_key: 'G2', capabilities: ['SYNTHESIS'] },
];
const SUB_TASKS = [
  { id: 'subtask-0', agent_handle: 'search-v2', action: 'Search the web for: X', depends_on: [] },
  { id: 'subtask-1', agent_handle: 'synth', action: 'Synthesize findings about: X', depends_on: ['subtask-0'] },
];

function teamTask(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task: 'X',
    agent_handle: 'search-v2',
    team: TEAM,
    sub_tasks: SUB_TASKS,
    execution_plan: [['subtask-0'], ['subtask-1']],
    status: 'pending',
    result: null,
    is_team: true,
    ...extra,
  };
}

describe('GET /api/execute-team/:task_id', () => {
  it('runs the rounds in order and stores every sub-task result', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'team-1', teamTask());
    const writes = trackUpdates(h);
    const sent: RequestInit[] = [];
    h.chain.http.on('POST', 'http://mcp.test/a2a', (_, init) => {
      sent.push(init);
      return a2aReply({ texts: [a2aText(init).startsWith('Search') ? 'Search results' : 'Synthesis'] });
    });

    const resp = await h.request('/api/execute-team/team-1', { headers });
    expect(resp.status).toBe(200);
    expect(resp.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    const events = await sseEvents(resp);
    expect(pairs(events)).toEqual([
      ['log', 'Team execution started — 2 agents via A2A'],
      ['log', 'Round 1: 1 sub-tasks'],
      ['tool_call', '[search-v2] Search the web for: X'],
      ['log', '[search-v2] Complete'],
      ['log', 'Round 2: 1 sub-tasks'],
      ['tool_call', '[synth] Synthesize findings about: X'],
      ['log', '[synth] Complete'],
      ['complete', 'Team execution complete'],
    ]);
    const data = events[7]?.data as { sub_task_count: number; agents_used: string[] };
    expect(data.sub_task_count).toBe(2);
    expect(new Set(data.agents_used)).toEqual(new Set(['search-v2', 'synth'])); // a Python set: order not defined

    // send_a2a_message(action, context_id=task_id): no skill id.
    expect(sent.map(a2aText)).toEqual(['Search the web for: X', 'Synthesize findings about: X']);
    for (const init of sent) {
      const params = bodyOf(init).params as Record<string, unknown>;
      expect(params.contextId).toBe('team-1');
      expect(params).not.toHaveProperty('metadata');
    }
    expect(writes).toEqual([
      { status: 'running' },
      { status: 'complete', context_id: 'team-1', result: { 'subtask-0': 'Search results', 'subtask-1': 'Synthesis' } },
    ]);
  });

  it('escapes the em dash as json.dumps(ensure_ascii=True) did', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'team-raw', teamTask());
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => a2aReply({ texts: ['ok'] }));
    const text = await (await h.request('/api/execute-team/team-raw', { headers })).text();
    expect(text.startsWith('data: {"type": "log", "timestamp": "')).toBe(true);
    expect(text).toContain('"message": "Team execution started \\u2014 2 agents via A2A"}\n\n');
  });

  it('records "No output" and errors per sub-task and still completes', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'team-mixed', teamTask({ execution_plan: [['subtask-0', 'subtask-1']] }));
    const writes = trackUpdates(h);
    h.chain.http.on('POST', 'http://mcp.test/a2a', (_, init) =>
      a2aText(init).startsWith('Search') ? a2aReply({ state: 'input-required', texts: [] }) : a2aError('boom'),
    );
    const events = await sseEvents(await h.request('/api/execute-team/team-mixed', { headers }));
    expect(pairs(events)).toEqual([
      ['log', 'Team execution started — 2 agents via A2A'],
      ['log', 'Round 1: 2 sub-tasks'],
      ['tool_call', '[search-v2] Search the web for: X'],
      ['log', '[search-v2] No output'],
      ['tool_call', '[synth] Synthesize findings about: X'],
      ['error', '[synth] A2A error: boom'],
      ['complete', 'Team execution complete'],
    ]);
    expect(writes.at(-1)).toEqual({
      status: 'complete',
      context_id: 'team-mixed',
      result: { 'subtask-0': 'No output (status: input-required)', 'subtask-1': 'Error: A2A error: boom' },
    });
  });

  it('truncates the action to 80 characters in tool_call', async () => {
    h = await createMarketplaceApp();
    const action = `Search the web for: ${'y'.repeat(100)}`;
    const subTasks = [{ id: 'subtask-0', agent_handle: 'search-v2', action, depends_on: [] }];
    const { headers } = await seedTask(h, 'team-long', teamTask({ team: [TEAM[0]], sub_tasks: subTasks, execution_plan: [['subtask-0']] }));
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => a2aReply({ texts: ['ok'] }));
    const events = await sseEvents(await h.request('/api/execute-team/team-long', { headers }));
    expect(events[0]?.message).toBe('Team execution started — 1 agents via A2A');
    expect(events[2]).toMatchObject({ type: 'tool_call', message: `[search-v2] ${action.slice(0, 80)}` });
  });

  it('reports an outer failure with str(exc) and marks the task failed', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'team-db', teamTask());
    const records = h.app.get(TaskRecords);
    const original = records.update.bind(records);
    const writes: Record<string, unknown>[] = [];
    vi.spyOn(records, 'update').mockImplementation(async (taskId, fields) => {
      writes.push(fields);
      if (fields.status === 'complete') throw new RuntimeError('db down');
      return original(taskId, fields);
    });
    h.chain.http.on('POST', 'http://mcp.test/a2a', () => a2aReply({ texts: ['ok'] }));
    const events = await sseEvents(await h.request('/api/execute-team/team-db', { headers }));
    expect(events.at(-1)).toMatchObject({ type: 'error', message: 'db down' });
    expect(events.map((e) => e.type)).not.toContain('complete');
    expect(writes.map((w) => w.status)).toEqual(['running', 'complete', 'failed']);
  });

  it('answers 404 for a task that is not a team task, unknown, or another wallet', async () => {
    h = await createMarketplaceApp();
    const single = await seedTask(h, 'single-1', { task: 't', agent_handle: 'a' });
    await seedTask(h, 'team-owned', teamTask());
    const stranger = { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` };
    const cases: [string, Record<string, string>][] = [
      ['/api/execute-team/single-1', single.headers],
      ['/api/execute-team/nope', stranger],
      ['/api/execute-team/team-owned', stranger],
    ];
    for (const [path, headers] of cases) {
      const resp = await h.request(path, { headers });
      expect(resp.status).toBe(404);
      expect(await resp.json()).toEqual({ detail: 'Team task not found or access denied' });
    }
  });

  it('executes the task hire-team stored', async () => {
    h = await createMarketplaceApp({ env: { X402_ENABLED: 'false' } });
    h.mockRegistry([
      { handle: 'search-v2', capabilities: ['WEB_SEARCH'], rate_stroops: 500_000 },
      { handle: 'synth', capabilities: ['SYNTHESIS'], rate_stroops: 1_000_000 },
    ]);
    const wallet = Keypair.random().publicKey();
    const headers = { authorization: `Bearer ${h.bearer(wallet)}` };
    const hire = await h.request('/api/hire-team', postJson({ task: 'X', capabilities: ['WEB_SEARCH', 'SYNTHESIS'], budget_xlm: 10 }, headers));
    expect(hire.ok).toBe(true);
    const { task_id: taskId } = (await hire.json()) as { task_id: string };
    // Without x402 there is no payer wallet; bind the task to one, as link-escrow would.
    await h.store.setWalletAddress(taskId, wallet);
    h.chain.http.on('POST', 'http://mcp.test/a2a', (_, init) => a2aReply({ texts: [`done: ${a2aText(init)}`] }));

    const events = await sseEvents(await h.request(`/api/execute-team/${taskId}`, { headers }));
    expect(pairs(events)).toEqual([
      ['log', 'Team execution started — 2 agents via A2A'],
      ['log', 'Round 1: 1 sub-tasks'],
      ['tool_call', '[search-v2] Search the web for: X'],
      ['log', '[search-v2] Complete'],
      ['log', 'Round 2: 1 sub-tasks'],
      ['tool_call', '[synth] Synthesize findings about: X'],
      ['log', '[synth] Complete'],
      ['complete', 'Team execution complete'],
    ]);
    expect(await h.app.get(TaskRecords).load(taskId)).toMatchObject({
      status: 'complete',
      result: { 'subtask-0': 'done: Search the web for: X', 'subtask-1': 'done: Synthesize findings about: X' },
    });
  });
});
