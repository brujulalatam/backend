import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskRecords } from '@/marketplace/store/task-records';
import { A2A, agentAnswer, fakeEscrow, messageOf, seedJob } from '@test/support/agents';
import { createApi, type Harness, json, newWallet } from '@test/support/app';
import { openEscrow } from '@test/support/deposit';

const FREE = { X402_ENABLED: 'false' };
const [searcher, writer] = [newWallet(), newWallet()];
const TEAM = {
  is_team: true,
  agent_handle: 'search-v2',
  team: [
    { handle: 'search-v2', public_key: searcher, capabilities: ['research'] },
    { handle: 'synth', public_key: writer, capabilities: ['writing'] },
  ],
  sub_tasks: [
    { id: 'subtask-0', agent_handle: 'search-v2', action: 'Search the web for: X', depends_on: [] },
    { id: 'subtask-1', agent_handle: 'synth', action: 'Synthesize findings about: X', depends_on: ['subtask-0'] },
  ],
  execution_plan: [['subtask-0'], ['subtask-1']],
};

describe('teams', () => {
  let h: Harness;
  afterEach(() => h.close());

  const hire = (capabilities: string[]) => h.call('POST /teams', { wallet: newWallet(), body: { task: 'Write about X', capabilities } });

  it('puts the best agent for each capability to work, in turns', async () => {
    h = await createApi({ env: FREE });
    h.mockRegistry([
      { handle: 'search-v2', capabilities: ['research'], rate_stroops: 1_000_000 },
      { handle: 'synth', capabilities: ['writing'], rate_stroops: 1_000_000 },
    ]);
    const { status, data } = await hire(['research', 'writing']);
    expect(status).toBe(201);
    expect(data).toMatchObject({ status: 'pending', output: null, settlement_status: 'pending' });
    expect(data.members.map(({ agent }: { agent: string }) => agent).sort()).toEqual(['search-v2', 'synth']);
    expect(data.rounds.flat().sort()).toEqual(data.steps.map(({ id }: { id: string }) => id).sort());
    expect(Number(data.budget_ceiling_usdc)).toBeGreaterThanOrEqual(Number(data.estimated_cost_usdc));
  });

  it('refuses a team nobody can be in, or too large', async () => {
    h = await createApi({ env: FREE });
    h.mockRegistry([]);
    const many = Array.from({ length: 11 }, (_, index) => `cap-${index}`);
    expect(await hire(['research'])).toMatchObject({ status: 404, code: 'no_agents_for_capabilities' });
    expect(await hire(many)).toMatchObject({ status: 413, code: 'too_many_capabilities', data: { max_capabilities: 10 } });
    await h.close();

    h = await createApi({ env: { ...FREE, MAX_TEAM_CAPABILITIES: '20' } });
    h.mockRegistry(many.map((capability) => ({ handle: `agent-${capability}`, capabilities: [capability] })));
    expect(await hire(many)).toMatchObject({ status: 413, code: 'team_too_large', data: { agents: 11, max_agents: 10 } });
  });

  it('runs each step and keeps what each one wrote', async () => {
    h = await createApi();
    const wallet = await seedJob(h, 't1', TEAM);
    const asked: string[] = [];
    h.chain.http.on('POST', A2A, (_, init) => {
      const { text, contextId } = messageOf(init);
      asked.push(`${contextId}: ${text}`);
      return text.startsWith('Search') ? agentAnswer({ texts: ['Three sources'] }) : new Response('oops', { status: 500 });
    });
    const events = await h.events('POST /teams/t1/execute', { wallet });
    expect(events.map(({ type }) => type)).toEqual(['log', 'tool_call', 'progress', 'log', 'tool_call', 'progress', 'complete']);
    expect(events.at(-1)?.data).toEqual({ task_id: 't1', delivered: 1, steps: 2 });
    expect(asked).toEqual(['t1: Search the web for: X', 't1: Synthesize findings about: X']);

    const { data } = await h.call('GET /teams/t1', { wallet });
    expect(data.status).toBe('complete');
    expect(data.steps.map(({ output }: { output: string }) => output)).toEqual([expect.stringContaining('Three sources'), expect.stringContaining('did not deliver')]);
    expect(data.output).toContain('Three sources');
    expect((await h.call('POST /teams/t1/execute', { wallet })).code).toBe('already_started');
    expect((await h.call('GET /teams/t1', { wallet: newWallet() })).code).toBe('not_found');
    expect((await h.call('GET /hires/t1', { wallet })).code).toBe('not_found');
  });

  it('fails when nobody delivered', async () => {
    h = await createApi();
    const wallet = await seedJob(h, 't1', TEAM);
    h.chain.http.on('POST', A2A, () => agentAnswer({ texts: [] }));
    expect((await h.events('POST /teams/t1/execute', { wallet })).at(-1)).toMatchObject({ type: 'error', code: 'agent_failed', data: { delivered: 0, steps: 2 } });
    expect(await h.app.get(TaskRecords).load('t1')).toMatchObject({ status: 'failed' });
    expect(await h.call('POST /teams/t1/settlement', { wallet })).toMatchObject({ code: 'wrong_state', data: { team_status: 'failed' } });
  });

  it('pays each one what its work cost, once', async () => {
    const orchestrator = Keypair.random();
    h = await createApi({ env: { ORCHESTRATOR_SECRET_KEY: orchestrator.secret() } });
    const wallet = await seedJob(h, 't1', { ...TEAM, escrow_tx: 'a'.repeat(64), status: 'complete', result: { 'subtask-0': 'Three sources', 'subtask-1': 'A report' } });
    const { settleTeam } = fakeEscrow(h, openEscrow('t1', wallet, orchestrator.publicKey()));
    h.chain.http.on('GET', 'http://mcp.test/v1/cost/', () => json({ total_stroops: 3500, by_agent: { 'search-v2': 1500, synth: 2000, stranger: 9 } }));
    expect((await h.call('POST /teams/t1/settlement', { wallet })).data).toMatchObject({
      settlement_status: 'settled',
      settlement: { tx: 'd'.repeat(64), shares: [{ account: searcher, amount_usdc: '0.0001500' }, { account: writer, amount_usdc: '0.0002000' }] },
    });
    expect(settleTeam.mock.calls[0]?.slice(1)).toEqual(['t1', [[searcher, 1500], [writer, 2000]]]);
    expect((await h.call('POST /teams/t1/settlement', { wallet })).data).toMatchObject({ settlement_status: 'settled', settlement: null });
    expect(settleTeam).toHaveBeenCalledTimes(1);
  });
});
