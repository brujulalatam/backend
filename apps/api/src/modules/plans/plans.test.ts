import { afterEach, describe, expect, it } from 'vitest';
import { createApi, type Harness, json, newWallet } from '@test/support/app';

const PLANNER = 'http://mcp.test/v1/execute';
const PLAN = {
  version: 1,
  objective: 'The bakery knows its customers',
  scope: { included: ['Customers'], excluded: ['Payments'] },
  milestones: [{ name: 'First customer', outcome: 'One customer is saved' }],
  tasks: [{ id: 't1', title: 'Save a customer', milestone: 'First customer', dependsOn: [] }],
  risks: [{ statement: 'Nobody uses it', mitigation: 'Try it with one shop' }],
  openQuestions: [],
  doneCriteria: ['Ten customers are saved'],
  status: 'draft',
};

describe('plans', () => {
  let h: Harness;
  afterEach(() => h.close());

  const answers = (body: unknown, status = 200) => h.chain.http.on('POST', PLANNER, () => json(body, status));
  const plan = (token = h.access.signIn(7), body: unknown = { brief: 'Build a CRM for a bakery' }) => h.call('POST /plans', { token, body });
  const sent = () => h.chain.http.calls.map(({ init }) => ({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) }));

  it('asks the planner with the key of the product', async () => {
    h = await createApi({ env: { AUTH_PAID_KEY: 'paid-key', AUTH_FREE_KEY: 'free-key' } });
    answers({ result: { plan: PLAN, skipped_files: [{ name: 'big.csv', reason: 'too long' }] }, error: null });
    expect(await plan()).toMatchObject({ status: 201, data: { plan: PLAN, skipped_files: [{ name: 'big.csv', reason: 'too long' }] } });
    expect(sent()).toMatchObject([{ headers: { 'X-API-Key': 'paid-key' }, body: { tool: 'pm-planner.plan', arguments: { brief: 'Build a CRM for a bakery' }, timeout: 280 } }]);
  });

  it('is for approved people, not for wallets', async () => {
    h = await createApi();
    expect(await plan('')).toMatchObject({ status: 401, code: 'github_session_required' });
    expect(await plan(h.tokenOf(newWallet()))).toMatchObject({ status: 401, code: 'github_session_required' });
    expect(await plan(h.access.signIn(7, 'pending'))).toMatchObject({ status: 403, code: 'person_not_approved' });
    expect(await plan(h.access.signIn(7, 'blocked'))).toMatchObject({ status: 403, code: 'person_blocked' });
    expect((await plan(h.access.signIn(7), {})).code).toBe('invalid_input');
    expect(h.chain.http.calls).toHaveLength(0);
  });

  it('tells a planner that failed from one that took too long', async () => {
    h = await createApi();
    answers({ error: 'invalid API key' }, 401);
    expect(await plan()).toMatchObject({ status: 502, code: 'agent_failed', data: { reason: 'invalid API key' } });
    answers({ result: { error: 'the model refused' } });
    expect((await plan()).data).toEqual({ reason: 'the model refused' });
    h.chain.http.on('POST', PLANNER, () => new Response('down', { status: 503 }));
    expect((await plan()).data).toEqual({ reason: 'it answered 503' });
    h.chain.http.on('POST', PLANNER, () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    expect(await plan()).toMatchObject({ status: 504, code: 'agent_timeout' });
  });

  it('has a limit for each person', async () => {
    h = await createApi({ env: { PM_PLANS_PER_HOUR: '2' } });
    answers({ result: { plan: PLAN } });
    expect((await plan()).status).toBe(201);
    expect((await plan()).status).toBe(201);
    const limited = await plan();
    expect(limited).toMatchObject({ status: 429, code: 'plan_limit_reached', data: { plans_per_hour: 2 } });
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(3_590);
    expect((await plan(h.access.signIn(8))).status).toBe(201);
  });
});
