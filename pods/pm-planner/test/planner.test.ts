import { describe, expect, it } from 'vitest';
import { PLAN_TOOL } from '@/plan-tool';
import { PLAN_INSTRUCTION, RETRY_PREFIX, REVISE_INSTRUCTION, SYSTEM } from '@/prompts';
import { completion, fakeClient, runRequests, testConfig, toolCompletion } from '@test/harness';

const BRIEF = 'A neighbourhood tool-sharing app for Salta';

const GOOD_PLAN = {
  objective: '  Let neighbours lend tools.  ',
  scope: { included: [' lending ', '', 3], excluded: ['payments'] },
  milestones: [
    { name: 'Lending works', outcome: 'A tool was lent', extra: 'kept' },
    { name: '', outcome: 'dropped' },
  ],
  tasks: [
    { id: ' t1 ', title: ' Build catalogue ', milestone: ' Lending works ', dependsOn: ['t0', ''] },
    { id: 't2', title: 'Invite neighbours' },
    { id: 't3' },
  ],
  risks: [{ statement: 'Nobody joins', mitigation: 'Seed with friends' }],
  openQuestions: [],
  doneCriteria: ['Ten loans happened'],
  entities: [{ name: 'Tool', description: 'Something to lend', ignored: true }],
  flows: [{ name: 'Borrow', steps: ['ask', 'pick up'] }, { name: 'Return' }],
  constraints: [
    { kind: 'security', statement: 'Only verified neighbours' },
    { kind: 'legal', statement: 'Follow local rules' },
    { statement: 'No kind given' },
  ],
};

const VALIDATED_PLAN = {
  version: 1,
  objective: 'Let neighbours lend tools.',
  scope: { included: ['lending'], excluded: ['payments'] },
  milestones: [{ name: 'Lending works', outcome: 'A tool was lent', extra: 'kept' }],
  tasks: [
    { id: 't1', title: 'Build catalogue', milestone: 'Lending works', dependsOn: ['t0'] },
    { id: 't2', title: 'Invite neighbours', milestone: '', dependsOn: [] },
  ],
  risks: [{ statement: 'Nobody joins', mitigation: 'Seed with friends' }],
  openQuestions: [
    'This plan declared nothing open, which is almost never true. Read it assuming something was decided without being stated.',
  ],
  doneCriteria: ['Ten loans happened'],
  status: 'draft',
  entities: [{ name: 'Tool', description: 'Something to lend' }],
  flows: [
    { name: 'Borrow', steps: ['ask', 'pick up'] },
    { name: 'Return', steps: [] },
  ],
  constraints: [
    { kind: 'security', statement: 'Only verified neighbours' },
    { kind: 'other', statement: 'Follow local rules' },
    { kind: 'other', statement: 'No kind given' },
  ],
};

const MINIMAL_PLAN = {
  objective: 'Ship it',
  milestones: [{ name: 'M1', outcome: 'Done' }],
  tasks: [{ id: 't1', title: 'Do it', milestone: 'M1' }],
  doneCriteria: ['It shipped'],
  openQuestions: ['Budget?'],
};

describe('pm-planner requests', () => {
  it('answers ping with the model and rejects unknown methods', async () => {
    const { client } = fakeClient([]);
    const output = await runRequests(client, [
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'shutdown' },
    ]);
    expect(output).toEqual([
      { jsonrpc: '2.0', id: 1, result: { status: 'ok', agent: 'pm-planner', model: 'test-model' } },
      { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'method not found: shutdown' } },
    ]);
  });

  it('rejects a short brief without calling the model', async () => {
    const { client, calls } = fakeClient([]);
    const output = await runRequests(client, [
      { jsonrpc: '2.0', id: 1, method: 'plan', params: { brief: '  tiny app  ' } },
      { jsonrpc: '2.0', id: 2, method: 'plan', params: 'short' },
      { jsonrpc: '2.0', id: 3, method: 'plan', params: [BRIEF] },
    ]);
    const error = { error: 'the brief is too short — describe the idea in at least 12 characters' };
    expect(output.map((m) => m.result)).toEqual([error, error, error]);
    expect(calls).toHaveLength(0);
  });

  it('needs an API key', async () => {
    const { client, calls } = fakeClient([]);
    const output = await runRequests(client, [{ jsonrpc: '2.0', id: 1, method: 'plan', params: { idea: BRIEF } }], testConfig({ apiKey: '' }));
    expect(output[0]?.result).toEqual({ error: 'OPENROUTER_API_KEY is not set, so there is no model to plan with' });
    expect(calls).toHaveLength(0);
  });

  it('plans through a forced deliver_plan call and validates field by field', async () => {
    const { client, calls } = fakeClient([toolCompletion([{ name: 'deliver_plan', args: GOOD_PLAN }])]);
    const output = await runRequests(client, [
      { jsonrpc: '2.0', id: 1, method: 'plan', params: JSON.stringify({ message: `  ${BRIEF}  ` }) },
    ]);
    expect(calls).toEqual([
      {
        model: 'test-model',
        messages: [
          { role: 'system', content: `${SYSTEM}\n\n${PLAN_INSTRUCTION}` },
          { role: 'user', content: `=== THE IDEA ===\n${BRIEF}` },
        ],
        tools: [PLAN_TOOL],
        tool_choice: { type: 'function', function: { name: 'deliver_plan' } },
        temperature: 0.3,
        max_tokens: 8000,
      },
    ]);
    expect(output[0]).toEqual({ jsonrpc: '2.0', id: 1, result: { plan: VALIDATED_PLAN, skipped_files: [] } });
  });

  it('reads the deliver_plan call by name, not by position', async () => {
    const { client } = fakeClient([
      toolCompletion([
        { name: 'think', args: { notes: 'x' } },
        { name: 'deliver_plan', args: MINIMAL_PLAN },
      ]),
    ]);
    const output = await runRequests(client, [{ jsonrpc: '2.0', id: 1, method: 'plan', params: { brief: BRIEF } }]);
    expect((output[0]?.result as { plan: { objective: string } }).plan.objective).toBe('Ship it');
  });

  it('retries once with the reason, then succeeds', async () => {
    const incomplete = { objective: 'Scope only', scope: { included: ['a'], excluded: ['b'] } };
    const { client, calls } = fakeClient([
      toolCompletion([{ name: 'deliver_plan', args: incomplete }], { content: 'first try' }),
      toolCompletion([{ name: 'deliver_plan', args: MINIMAL_PLAN }]),
    ]);
    const output = await runRequests(client, [{ jsonrpc: '2.0', id: 1, method: 'plan', params: { brief: BRIEF } }]);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.messages.slice(2)).toEqual([
      { role: 'assistant', content: 'first try' },
      {
        role: 'user',
        content: RETRY_PREFIX.replace(
          '{reason}',
          'the plan is missing milestones, tasks, doneCriteria — a plan without those is not actionable',
        ),
      },
    ]);
    expect(output[0]?.result).toMatchObject({ plan: { objective: 'Ship it', openQuestions: ['Budget?'] } });
  });

  it('gives up after two unusable answers', async () => {
    const { client } = fakeClient([completion('Here is prose instead.'), completion(null)]);
    const output = await runRequests(client, [{ jsonrpc: '2.0', id: 1, method: 'plan', params: { brief: BRIEF } }]);
    expect(output[0]?.result).toEqual({
      error: 'the model failed twice: the model answered without calling deliver_plan',
    });
  });

  it('explains truncated JSON as a token ceiling problem', async () => {
    const truncated = '{"objective": "x';
    const { client } = fakeClient([
      toolCompletion([{ name: 'deliver_plan', args: truncated }]),
      toolCompletion([{ name: 'deliver_plan', args: truncated }]),
    ]);
    const output = await runRequests(client, [{ jsonrpc: '2.0', id: 1, method: 'plan', params: { brief: BRIEF } }]);
    const { error } = output[0]?.result as { error: string };
    expect(error.startsWith("the model failed twice: the model's plan was not valid JSON (")).toBe(true);
    expect(error.endsWith('); it is 16 characters and was probably cut off — raise PM_MAX_TOKENS (currently 8000)')).toBe(true);
  });

  it('stops at the length ceiling and on provider errors without retrying', async () => {
    const { client, calls } = fakeClient([
      toolCompletion([{ name: 'deliver_plan', args: MINIMAL_PLAN }], { finishReason: 'length' }),
      new Error('429 Rate limit reached'),
    ]);
    const output = await runRequests(
      client,
      [
        { jsonrpc: '2.0', id: 1, method: 'plan', params: { brief: BRIEF } },
        { jsonrpc: '2.0', id: 2, method: 'plan', params: { brief: BRIEF } },
      ],
      testConfig({ maxTokens: 2000 }),
    );
    expect(calls).toHaveLength(2);
    expect(output.map((m) => m.result)).toEqual([
      { error: 'the model hit its 2000-token ceiling before finishing the plan — raise PM_MAX_TOKENS' },
      { error: 'the model provider refused the request: 429 Rate limit reached' },
    ]);
  });

  it('reports non-plan failures as -32000', async () => {
    const empty = { ...completion('x'), choices: [] };
    const { client } = fakeClient([
      empty,
      toolCompletion([{ name: 'deliver_plan', args: { ...MINIMAL_PLAN, tasks: [{ id: 't1', title: 'x', milestone: 5 }] } }]),
    ]);
    const output = await runRequests(client, [
      { jsonrpc: '2.0', id: 1, method: 'plan', params: { brief: BRIEF } },
      { jsonrpc: '2.0', id: 2, method: 'plan', params: { brief: BRIEF } },
      { jsonrpc: '2.0', id: 3, method: 'plan', params: { brief: BRIEF, context_files: 7 } },
    ]);
    expect(output.map((m) => m.error)).toEqual([
      { code: -32000, message: 'list index out of range' },
      { code: -32000, message: "'int' object has no attribute 'strip'" },
      { code: -32000, message: "'int' object is not iterable" },
    ]);
  });

  it('renders context files within the budget and reports what it skipped', async () => {
    const { client, calls } = fakeClient([toolCompletion([{ name: 'deliver_plan', args: MINIMAL_PLAN }])]);
    const files = [
      { name: 'notes.md', content: 'Our notes' },
      'loose string',
      { name: 'scan.pdf', content: null, reason: 'binary file' },
      { content: null },
      { name: 'data.json', content: { a: 1 } },
      { name: 'blank.txt', content: '   ' },
      { name: 'huge.txt', content: 'x'.repeat(31) },
      { name: 'second.md', content: 'y'.repeat(25) },
      { name: 'third.md', content: 'zz' },
    ];
    const output = await runRequests(
      client,
      [{ jsonrpc: '2.0', id: 1, method: 'plan', params: { brief: BRIEF, context_files: files } }],
      testConfig({ maxFileChars: 30, maxContextChars: 30 }),
    );
    const skipped = [
      { name: 'loose string', reason: 'not a file object' },
      { name: 'scan.pdf', reason: 'binary file' },
      { name: 'unnamed', reason: 'no content' },
      { name: 'data.json', reason: 'content is not text' },
      { name: 'blank.txt', reason: 'empty' },
      { name: 'huge.txt', reason: '31 characters, over the 30 limit for one file' },
      { name: 'second.md', reason: 'the 30-character context budget was already full' },
    ];
    expect((output[0]?.result as { skipped_files: unknown }).skipped_files).toEqual(skipped);
    expect(calls[0]?.messages[1]?.content).toBe(
      '=== CONTEXT PROVIDED BY THE USER ===\n\n' +
        '=== FILE: notes.md ===\nOur notes\n\n=== FILE: third.md ===\nzz' +
        '\n\n=== NOT READ ===\nThese files were provided but could not be included: ' +
        'loose string, scan.pdf, unnamed, data.json, blank.txt, huge.txt, second.md. Do not assume what they contain.' +
        `\n\n=== THE IDEA ===\n${BRIEF}`,
    );
  });
});

describe('pm-planner revise', () => {
  const PREVIOUS = {
    version: 3,
    objective: 'Let neighbours lend tools.',
    scope: { included: ['lending'], excluded: ['payments'] },
    milestones: [{ name: 'Lending works', outcome: 'A tool was lent' }],
    tasks: [
      { id: 't1', title: 'Build catalogue', dependsOn: [] },
      { id: 't2', title: 'Invite', dependsOn: ['t1', 't0'] },
    ],
    risks: [{ statement: 'Nobody joins', mitigation: 'Seed' }],
    openQuestions: ['Budget?'],
    doneCriteria: ['Ten loans'],
  };

  it('needs the previous plan and the feedback', async () => {
    const { client } = fakeClient([]);
    const output = await runRequests(client, [
      { jsonrpc: '2.0', id: 1, method: 'revise', params: { plan: { objective: '' }, feedback: 'x' } },
      { jsonrpc: '2.0', id: 2, method: 'revise', params: { plan: PREVIOUS, feedback: '   ' } },
    ]);
    expect(output.map((m) => m.result)).toEqual([
      { error: 'revise needs the plan being revised' },
      { error: 'revise needs the feedback that rejected the plan' },
    ]);
  });

  it('sends the rejected plan as prose and bumps the version', async () => {
    const { client, calls } = fakeClient([
      toolCompletion([{ name: 'deliver_plan', args: MINIMAL_PLAN }]),
      toolCompletion([{ name: 'deliver_plan', args: MINIMAL_PLAN }]),
    ]);
    const output = await runRequests(client, [
      { jsonrpc: '2.0', id: 1, method: 'revise', params: { plan: PREVIOUS, feedback: ' Drop payments entirely ' } },
      { jsonrpc: '2.0', id: 2, method: 'revise', params: { plan: { objective: 'Old' }, feedback: 'Again' } },
    ]);
    expect(calls[0]?.messages).toEqual([
      { role: 'system', content: `${SYSTEM}\n\n${REVISE_INSTRUCTION}` },
      {
        role: 'user',
        content:
          '=== THE PLAN THEY REJECTED ===\n' +
          'Objective: Let neighbours lend tools.\n\n' +
          'In scope:\n- lending\n\n' +
          'Out of scope:\n- payments\n\n' +
          'Milestones:\n- Lending works: A tool was lent\n\n' +
          'Tasks:\n- [t1] Build catalogue\n- [t2] Invite (after t1, t0)\n\n' +
          'Risks:\n- Nobody joins → Seed\n\n' +
          'Open questions:\n- Budget?\n\n' +
          'Done when:\n- Ten loans' +
          '\n\n=== WHAT THEY SAID ===\nDrop payments entirely',
      },
    ]);
    expect(calls[1]?.messages[1]?.content).toBe('=== THE PLAN THEY REJECTED ===\nObjective: Old\n\n=== WHAT THEY SAID ===\nAgain');
    const first = (output[0]?.result as { plan: Record<string, unknown> }).plan;
    expect(first.version).toBe(4);
    expect(first.revisionOf).toEqual({ version: 3, feedback: 'Drop payments entirely' });
    expect(Object.keys(first)[0]).toBe('version');
    expect(Object.keys(first).at(-1)).toBe('revisionOf');
    const second = (output[1]?.result as { plan: Record<string, unknown> }).plan;
    expect(second.version).toBe(2);
    expect(second.revisionOf).toEqual({ version: 1, feedback: 'Again' });
  });
});
