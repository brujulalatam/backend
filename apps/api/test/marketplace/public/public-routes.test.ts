import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { EvidenceClient, EvidenceNotConfigured } from '@/marketplace/stellar/evidence';
import { StellarAccounts } from '@/marketplace/stellar/identity';
import { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { TaskRecords } from '@/marketplace/store/task-records';
import { createMarketplaceApp, type Harness, json, postJson, sseEvents } from '@test/marketplace/support/app';

/**
 * Routes with no Python test of their own, checked against server.py and
 * stellar_health.py: the Stellar health snapshot and gauges, the registry
 * listing, agent detail, the escrow views, the public verifier, onboarding,
 * discover, the Hebbian views and the evidence-gated result.
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const HORIZON = 'https://horizon-testnet.stellar.org';
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

describe('GET /health/stellar and /metrics/stellar', () => {
  it('report the orchestrator balance, Horizon reachability and the gauges', async () => {
    const orchestrator = Keypair.random();
    h = await createMarketplaceApp({ env: { ORCHESTRATOR_SECRET_KEY: orchestrator.secret(), STELLAR_LOW_BALANCE_XLM: '10' } });
    // Later routes win: the root first, then the account under it.
    h.chain.http.on('GET', HORIZON, () => json({}));
    h.chain.http.on('GET', `${HORIZON}/accounts/${orchestrator.publicKey()}`, () =>
      json({ balances: [{ asset_type: 'credit_alphanum4', balance: '5' }, { asset_type: 'native', balance: '7.5000000' }] }),
    );
    const snapshot = await (await h.request('/health/stellar')).json();
    expect(snapshot).toEqual({
      network: 'testnet',
      horizon_url: HORIZON,
      orchestrator: {
        configured: true,
        public_key: orchestrator.publicKey(),
        xlm_balance: 7.5,
        min_balance_xlm: 10,
        low_balance: true,
      },
      checks: { horizon_reachable: true },
    });
    const metrics = await h.request('/metrics/stellar');
    expect(metrics.headers.get('content-type')).toContain('text/plain; version=0.0.4');
    expect(await metrics.text()).toBe(
      [
        '# HELP stellar_orchestrator_xlm_balance Orchestrator account XLM balance.',
        '# TYPE stellar_orchestrator_xlm_balance gauge',
        'stellar_orchestrator_xlm_balance{network="testnet"} 7.5',
        '# HELP stellar_horizon_up Horizon reachability (1=up, 0=down).',
        '# TYPE stellar_horizon_up gauge',
        'stellar_horizon_up{network="testnet"} 1',
        '# HELP stellar_orchestrator_low_balance 1 when orchestrator XLM is below the threshold.',
        '# TYPE stellar_orchestrator_low_balance gauge',
        'stellar_orchestrator_low_balance{network="testnet"} 1',
        '',
      ].join('\n'),
    );
  });

  it('leave the balance line out without a key, and report Horizon down', async () => {
    h = await createMarketplaceApp();
    const snapshot = (await (await h.request('/health/stellar')).json()) as Record<string, Record<string, unknown>>;
    expect(snapshot.orchestrator).toMatchObject({ configured: false, public_key: null, xlm_balance: null, low_balance: false });
    expect(snapshot.checks).toEqual({ horizon_reachable: false });
    const text = await (await h.request('/metrics/stellar')).text();
    expect(text).not.toContain('stellar_orchestrator_xlm_balance{');
    expect(text).toContain('stellar_horizon_up{network="testnet"} 0');
  });
});

describe('GET /api/registry', () => {
  it('hides test and demo handles unless include_test is set', async () => {
    h = await createMarketplaceApp();
    h.mockRegistry([
      { handle: 'research-agent', capabilities: ['research'], rate_stroops: 2_000_000, model_tier: 'pro' },
      { handle: 'test-tool-1792540296' },
      { handle: 'demo-thing' },
    ]);
    vi.spyOn(h.app.get(ToolRegistry), 'getRep').mockResolvedValue(42);
    const visible = (await (await h.request('/api/registry')).json()) as { agents: Record<string, unknown>[] };
    expect(visible.agents).toHaveLength(1);
    expect(visible.agents[0]).toMatchObject({
      handle: 'research-agent',
      tier: 'pro',
      capabilities: ['research'],
      rate_stroops: 2_000_000,
      rate_xlm: 0.2,
      rep_score: 42,
    });
    const all = (await (await h.request('/api/registry?include_test=1')).json()) as { agents: unknown[] };
    expect(all.agents).toHaveLength(3);
    expect((await h.request('/api/registry?include_test=maybe')).status).toBe(422);
  });
});

describe('GET /api/agent/:public_key', () => {
  it("returns Horizon's balances, claimable balances, data and the manifest", async () => {
    h = await createMarketplaceApp();
    const pk = Keypair.random().publicKey();
    const data = { 'cap:research': Buffer.from('1').toString('base64'), model_tier: Buffer.from('pro').toString('base64') };
    h.chain.http.on('GET', `${HORIZON}/accounts/${pk}`, () => json({ balances: [{ asset_type: 'native', balance: '1.0' }], data }));
    h.chain.http.on('GET', `${HORIZON}/claimable_balances?claimant=${pk}`, () =>
      json({ _embedded: { records: [{ id: 'cb1' }] } }),
    );
    const body = await (await h.request(`/api/agent/${pk}`)).json();
    expect(body).toEqual({
      public_key: pk,
      manifest: { capabilities: ['research'], model_tier: 'pro', rate_stroops: null },
      balances: [{ asset_type: 'native', balance: '1.0' }],
      claimable_balances: [{ id: 'cb1' }],
      horizon_data: data,
    });
  });

  it('answers 404 when Horizon has no such account', async () => {
    h = await createMarketplaceApp();
    h.chain.http.on('GET', `${HORIZON}/accounts/`, () => json({ title: 'Resource Missing', status: 404 }, 404));
    const resp = await h.request('/api/agent/GNOPE');
    expect(resp.status).toBe(404);
    expect(((await resp.json()) as { detail: string }).detail).toMatch(/^Account not found: /);
  });
});

describe('escrow views', () => {
  it('GET /api/escrows lists locked tasks from the database, limit clamped to 1..100', async () => {
    h = await createMarketplaceApp();
    const tx = 'a'.repeat(64);
    await h.store.createTask({ taskId: 't-esc', agentHandle: 'agent-x', escrowTx: tx, deadlineUnix: 123 });
    await h.store.createTask({ taskId: 't-none', agentHandle: 'agent-y' });
    const body = (await (await h.request('/api/escrows?limit=0')).json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      count: 1,
      network: 'testnet',
      escrow_contract: h.settings.x402.escrowContract,
      contract_url: `https://stellar.expert/explorer/testnet/contract/${h.settings.x402.escrowContract}`,
    });
    expect((body.escrows as Record<string, unknown>[])[0]).toMatchObject({
      task_id: 't-esc',
      agent_handle: 'agent-x',
      escrow_tx: tx,
      status: 'pending',
      settled: false,
      refunded: false,
      deadline_unix: 123,
      refund_tx_hash: '',
      tx_url: `https://stellar.expert/explorer/testnet/tx/${tx}`,
    });
    expect((await h.request('/api/escrows?limit=abc')).status).toBe(422);
  });

  it('GET /api/escrow/:task_id merges the chain entry with the stored task', async () => {
    h = await createMarketplaceApp();
    vi.spyOn(h.app.get(EscrowClient), 'getEscrowStatus').mockResolvedValue({ task_id: 't1', status: 'Created', amount: 5 });
    await h.store.createTask({ taskId: 't1', deadlineUnix: 99 });
    expect(await (await h.request('/api/escrow/t1')).json()).toEqual({
      task_id: 't1',
      status: 'Created',
      amount: 5,
      server_status: 'pending',
      settled: false,
      refunded: false,
      deadline_unix: 99,
    });
  });
});

describe('public verifier', () => {
  it('GET /api/verify/:id says plainly when nothing was attested, and 503/502 on errors', async () => {
    h = await createMarketplaceApp({ env: { EVIDENCE_CONTRACT: 'CDW2GATRG5M3AZQFLL6ZZLIIIDAB7Y5QRA3UASESJCJVQF7JPXIFLNVK' } });
    const evidence = h.app.get(EvidenceClient);
    const spy = vi.spyOn(evidence, 'getAttestation').mockResolvedValue(null);
    expect(await (await h.request('/api/verify/t1')).json()).toEqual({
      task_id: 't1',
      attested: false,
      contract: 'CDW2GATRG5M3AZQFLL6ZZLIIIDAB7Y5QRA3UASESJCJVQF7JPXIFLNVK',
      explorer: 'https://stellar.expert/explorer/testnet/contract/CDW2GATRG5M3AZQFLL6ZZLIIIDAB7Y5QRA3UASESJCJVQF7JPXIFLNVK',
      note: 'no attestation on chain for this task. That is not a verdict — it means nothing has been checked yet.',
    });
    spy.mockResolvedValue({ task_id: 't1', agent: 'GA', evidence_hash: 'ab', passed: true, attested_at: 7 });
    expect(await (await h.request('/api/verify/t1')).json()).toMatchObject({ attested: true, verdict: 'passed', attested_at: 7 });
    spy.mockRejectedValue(new EvidenceNotConfigured('EVIDENCE_CONTRACT is not set'));
    const unconfigured = await h.request('/api/verify/t1');
    expect(unconfigured.status).toBe(503);
    expect(await unconfigured.json()).toEqual({
      detail: 'no attestation layer is configured on this deployment: EVIDENCE_CONTRACT is not set',
    });
    spy.mockRejectedValue(new TypeError('boom'));
    const broken = await h.request('/api/verify/t1');
    expect(broken.status).toBe(502);
    expect(await broken.json()).toEqual({ detail: 'could not read the attestation (TypeError: boom)' });
  });

  it('POST /api/verify compares the recomputed hash with the chain', async () => {
    h = await createMarketplaceApp();
    const evidence = h.app.get(EvidenceClient);
    const body = { task_id: 't9', brief: 'Write a summary', output: words(30), agent_handle: 'writer', called_tools: ['a2a'] };
    const none = (await (await h.request('/api/verify', postJson(body))).json()) as Record<string, unknown>;
    // No EVIDENCE_CONTRACT: getAttestation raises EvidenceNotConfigured.
    expect(none).toEqual({ detail: expect.stringContaining('EVIDENCE_CONTRACT') });

    vi.spyOn(evidence, 'getAttestation').mockResolvedValue(null);
    const unattested = (await (await h.request('/api/verify', postJson(body))).json()) as Record<string, unknown>;
    expect(unattested).toMatchObject({ attested: false, matches: false, verdict: null, recomputed_verdict: 'passed' });
    const computed = unattested.computed_hash as string;
    expect(computed).toMatch(/^[0-9a-f]{64}$/);

    vi.spyOn(evidence, 'getAttestation').mockResolvedValue({
      task_id: 't9',
      agent: 'GA',
      evidence_hash: computed.toUpperCase(),
      passed: false,
      attested_at: 1,
    });
    const failed = (await (await h.request('/api/verify', postJson(body))).json()) as Record<string, unknown>;
    expect(failed).toMatchObject({
      attested: true,
      matches: true,
      verdict: 'failed',
      attested_hash: computed,
      conclusion: 'This is the deliverable that was checked, and the check failed. The client should have been refunded.',
    });

    const other = (await (await h.request('/api/verify', postJson({ ...body, output: words(31) }))).json()) as Record<string, unknown>;
    expect(other.matches).toBe(false);
    expect(String(other.conclusion)).toMatch(/^This is NOT the deliverable that was checked\./);

    const invalid = await h.request('/api/verify', postJson({ ...body, called_tools: 'a2a' }));
    expect(invalid.status).toBe(422);
    expect(((await invalid.json()) as { detail: Record<string, unknown>[] }).detail[0]).toMatchObject({
      type: 'list_type',
      loc: ['body', 'called_tools'],
    });
  });
});

describe('POST /api/onboard', () => {
  it('needs a credential header (the auth gate), then streams each step', async () => {
    h = await createMarketplaceApp();
    const body = { handle: 'new-agent', capabilities: ['research'], tier: 'budget', rate_stroops: 1000 };
    expect((await h.request('/api/onboard', postJson(body))).status).toBe(401);

    const accounts = h.app.get(StellarAccounts);
    vi.spyOn(accounts, 'fundTestnet').mockResolvedValue(true);
    vi.spyOn(accounts, 'setCapabilityManifest').mockResolvedValue('manifest-tx');
    vi.spyOn(accounts, 'establishRepTrustline').mockResolvedValue('trust-tx');
    const register = vi.spyOn(h.app.get(ToolRegistry), 'submitRegisterTool').mockResolvedValue('register-tx');
    vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 500 });
    const resp = await h.request('/api/onboard', postJson(body, { authorization: 'Bearer anything' }));
    const events = await sseEvents(resp);
    vi.useRealTimers();
    expect(events.map((e) => `${e.step}:${e.status}`)).toEqual([
      'keypair:done',
      'fund:running',
      'fund:done',
      'manifest:running',
      'manifest:done',
      'trustline:running',
      'trustline:done',
      'register:running',
      'register:done',
      'complete:done',
    ]);
    expect(events[4]?.data).toEqual({ tx_hash: 'manifest-tx' });
    expect(events[0]?.data).toEqual(events[9]?.data);
    expect(register.mock.calls[0]?.[1]).toMatchObject({ url: 'http://localhost:3001/invoke/new-agent', maxTokens: 4096 });
  });

  it('stops at the first failing step with its message', async () => {
    h = await createMarketplaceApp();
    vi.spyOn(h.app.get(StellarAccounts), 'fundTestnet').mockResolvedValue(false);
    const resp = await h.request(
      '/api/onboard',
      postJson({ handle: 'x', capabilities: [], tier: 't', rate_stroops: 1 }, { authorization: 'Bearer anything' }),
    );
    const events = await sseEvents(resp);
    expect(events.at(-1)).toMatchObject({ step: 'fund', status: 'error', data: { message: 'Friendbot failed' } });
  });
});

describe('POST /api/discover', () => {
  it('filters by capability and budget and sorts by Hebbian confidence then reputation', async () => {
    h = await createMarketplaceApp();
    h.mockRegistry([
      { handle: 'cheap', capabilities: ['Research'], rate_stroops: 1_000_000 },
      { handle: 'pricey', capabilities: ['research'], rate_stroops: 900_000_000 },
      { handle: 'other', capabilities: ['design'] },
    ]);
    const resp = await h.request('/api/discover', postJson({ task: 'x', capabilities: ['research'], budget_xlm: 1 }));
    const body = (await resp.json()) as { agents: Record<string, unknown>[]; hebbian_nodes: number };
    expect(body.agents.map((a) => a.handle)).toEqual(['cheap']);
    expect(body.agents[0]).toMatchObject({ rate_xlm: 0.1, rep_score: 0, hebbian_confidence: null });
    expect(body.hebbian_nodes).toBe(0);
    const invalid = await h.request('/api/discover', postJson({ task: 'x', capabilities: 'research', budget_xlm: 'a lot' }));
    expect(invalid.status).toBe(422);
    expect(((await invalid.json()) as { detail: unknown[] }).detail).toHaveLength(2);
  });
});

describe('Hebbian views', () => {
  it('report an empty graph', async () => {
    h = await createMarketplaceApp();
    expect(await (await h.request('/api/hebbian')).json()).toEqual({
      nodes: 0,
      edges: 0,
      agent_findings: [],
      extracted_facts: [],
      personality: null,
    });
    expect(await (await h.request('/api/hebbian/graph')).json()).toEqual({ nodes: [], edges: [] });
  });
});

describe('GET /api/result/:task_id (the evidence gate)', () => {
  async function seed(harness: Harness, wallet: string, output: string) {
    await harness.app.get(TaskRecords).save('task-r', {
      task_id: 'task-r',
      wallet_address: wallet,
      agent_handle: 'writer',
      agent_capabilities: ['writing'],
      task: 'Write a short note',
      escrow_tx: 'e'.repeat(64),
      deadline_unix: Math.trunc(Date.now() / 1000) + 300,
      status: 'complete',
      result: { final_response: output, called_tools: ['a2a'] },
    });
  }

  it('settles at the tracked cost when the chain allows it', async () => {
    const orchestrator = Keypair.random();
    h = await createMarketplaceApp({ env: { ORCHESTRATOR_SECRET_KEY: orchestrator.secret() } });
    const wallet = Keypair.random().publicKey();
    await seed(h, wallet, words(40));
    vi.spyOn(h.app.get(EscrowClient), 'getEscrowStatus').mockResolvedValue({ task_id: 'task-r', status: 'Created', agent: 'GAGENT' });
    const attest = vi.spyOn(h.app.get(EvidenceClient), 'attest').mockResolvedValue({ hash: 'att-tx', status: 'SUCCESS', error: null });
    vi.spyOn(h.app.get(EvidenceClient), 'settlementAllowed').mockResolvedValue([true, 'a passing attestation matches']);
    const settle = vi
      .spyOn(h.app.get(EscrowClient), 'settleEscrow')
      .mockResolvedValue({ hash: 'settle-tx', status: 'SUCCESS', error: null });
    h.chain.http.on('GET', 'http://mcp.test/v1/cost/', () => json({ total_stroops: 1500, entries: [{ a: 1 }], by_agent: { writer: 1500 } }));

    const resp = await h.request('/api/result/task-r', { headers: { authorization: `Bearer ${h.bearer(wallet)}` } });
    const body = (await resp.json()) as Record<string, unknown>;
    expect(resp.status).toBe(200);
    expect(attest.mock.calls[0]?.slice(1, 3)).toEqual(['task-r', 'GAGENT']);
    expect(settle.mock.calls[0]?.slice(1)).toEqual(['task-r', 1500]);
    expect(body).toMatchObject({
      status: 'complete',
      input_tokens: 4,
      output_tokens: 40,
      compliant: true,
      max_ratio: 200,
      settlement: {
        settle_tx: { hash: 'settle-tx', status: 'SUCCESS', error: null },
        actual_cost_stroops: 1500,
        actual_cost_usdc: '0.0001500',
        cost_breakdown: [{ a: 1 }],
        by_agent: { writer: 1500 },
      },
      settlement_status: 'settled',
      refund: null,
    });
    expect((body.evidence as Record<string, unknown>).gate).toEqual({ allowed: true, reason: 'a passing attestation matches' });
    expect(await h.store.getTask('task-r')).toMatchObject({ settled: 1 });
  });

  it('refunds on a recorded failing verdict', async () => {
    const orchestrator = Keypair.random();
    h = await createMarketplaceApp({ env: { ORCHESTRATOR_SECRET_KEY: orchestrator.secret() } });
    const wallet = Keypair.random().publicKey();
    await seed(h, wallet, 'Error: the agent failed');
    vi.spyOn(h.app.get(EscrowClient), 'getEscrowStatus').mockResolvedValue({ task_id: 'task-r', status: 'Created' });
    vi.spyOn(h.app.get(EvidenceClient), 'attest').mockResolvedValue({ hash: 'att-tx', status: 'SUCCESS', error: null });
    vi.spyOn(h.app.get(EvidenceClient), 'settlementAllowed').mockResolvedValue([false, 'the attestation failed']);
    vi.spyOn(h.app.get(EscrowClient), 'refundEscrow').mockResolvedValue({ hash: 'refund-tx', status: 'SUCCESS', error: null });

    const body = (await (
      await h.request('/api/result/task-r', { headers: { authorization: `Bearer ${h.bearer(wallet)}` } })
    ).json()) as Record<string, unknown>;
    expect(body.compliant).toBe(false);
    expect(body.settlement_status).toBe('refunded');
    expect(body.refund).toMatchObject({
      refund_tx: 'refund-tx',
      status: 'SUCCESS',
      reason: 'the evidence attestation recorded a failing verdict',
    });
    expect(await h.store.getTask('task-r')).toMatchObject({ refunded: 1, status: 'refunded' });
  });

  it('only answers the task owner', async () => {
    h = await createMarketplaceApp();
    await seed(h, Keypair.random().publicKey(), words(40));
    const resp = await h.request('/api/result/task-r', {
      headers: { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` },
    });
    expect(resp.status).toBe(404);
    expect(await resp.json()).toEqual({ detail: 'Task not found or access denied' });
  });
});
