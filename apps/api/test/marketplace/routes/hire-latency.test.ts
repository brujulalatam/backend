import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeError } from '@/marketplace/common/py';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { sleepMs } from '@test/marketplace/routes/helpers';
import { createMarketplaceApp, type Harness, postJson } from '@test/marketplace/support/app';

/**
 * Port of agent/tests/test_hire_latency.py (all of it is mocked): POST
 * /api/hire must answer quickly because `claim_task` runs in the background.
 * x402 is off, as the Python tests patched `X402_ENABLED` to False. The
 * patched `create_escrow`, `submit_claim_task`, `_load_orchestrator_kp` and
 * `list_active_full` become spies on the corresponding providers.
 */
const MOCK_TOOL = {
  handle: 'latency-agent',
  agent: 'GABCDEF123456',
  capabilities: ['research'],
  model_tier: 'SONNET',
  rate_stroops: 1_000_000,
  max_tokens: 4096,
  active: true,
  url: 'http://localhost:3001/invoke',
  regis: 1000,
};

const HIRE_BODY = { agent_handle: 'latency-agent', task: 'test task', budget_xlm: 100.0 };

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function setup(): Promise<Harness> {
  const harness = await createMarketplaceApp({ env: { X402_ENABLED: 'false' } });
  harness.mockRegistry([MOCK_TOOL]);
  return harness;
}

/** `time.sleep(0.2)` then the balance id and tx (simulates 2 RPC calls). */
async function slowCreateEscrow(): Promise<{ balanceId: string; txHash: string }> {
  await sleepMs(200);
  return { balanceId: 'mock_balance_id', txHash: 'mock_escrow_tx' };
}

/** `time.sleep(0.4)` then a hash (simulates 4 RPC calls). */
async function slowClaimTask(): Promise<string> {
  await sleepMs(400);
  return 'mock_claim_hash';
}

describe('hire latency guards', () => {
  it('responds in under 2 seconds', async () => {
    h = await setup();
    vi.spyOn(h.app.get(Orchestrator), 'keypair').mockReturnValue(Keypair.random());
    vi.spyOn(h.app.get(EscrowClient), 'createEscrow').mockImplementation(slowCreateEscrow);
    vi.spyOn(h.app.get(ToolRegistry), 'submitClaimTask').mockImplementation(slowClaimTask);
    const start = performance.now();
    const resp = await h.request('/api/hire', postJson(HIRE_BODY, { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` }));
    const elapsed = (performance.now() - start) / 1000;
    expect(resp.status).toBe(200);
    expect(elapsed).toBeLessThan(2.0);
  });

  it('a claim_task failure does not block the response', async () => {
    h = await setup();
    vi.spyOn(h.app.get(Orchestrator), 'keypair').mockReturnValue(Keypair.random());
    vi.spyOn(h.app.get(EscrowClient), 'createEscrow').mockImplementation(slowCreateEscrow);
    vi.spyOn(h.app.get(ToolRegistry), 'submitClaimTask').mockRejectedValue(new RuntimeError('RPC timeout'));
    const start = performance.now();
    const resp = await h.request('/api/hire', postJson(HIRE_BODY, { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` }));
    const elapsed = (performance.now() - start) / 1000;
    expect(resp.ok, `Hire should succeed even when claim_task fails: ${await resp.clone().text()}`).toBe(true);
    // Faster since claim_task fails immediately (no 400 ms delay)
    expect(elapsed).toBeLessThan(1.0);
  });

  it('returns a valid response shape', async () => {
    h = await setup();
    vi.spyOn(h.app.get(Orchestrator), 'keypair').mockReturnValue(Keypair.random());
    vi.spyOn(h.app.get(EscrowClient), 'createEscrow').mockResolvedValue({ balanceId: 'bid', txHash: 'tx' });
    vi.spyOn(h.app.get(ToolRegistry), 'submitClaimTask').mockResolvedValue('hash');
    const resp = await h.request('/api/hire', postJson(HIRE_BODY, { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` }));
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as Record<string, unknown>;
    expect(data).toHaveProperty('task_id');
    expect(String(data.task_id)).toHaveLength(32); // uuid4 hex
    expect(data).toHaveProperty('deadline_unix');
  });

  it('is fast without an orchestrator key and touches no chain', async () => {
    h = await setup();
    vi.spyOn(h.app.get(Orchestrator), 'keypair').mockReturnValue(null);
    const createEscrow = vi.spyOn(h.app.get(EscrowClient), 'createEscrow').mockResolvedValue({ balanceId: '', txHash: '' });
    const claim = vi.spyOn(h.app.get(ToolRegistry), 'submitClaimTask').mockResolvedValue('hash');
    const start = performance.now();
    const resp = await h.request('/api/hire', postJson(HIRE_BODY, { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` }));
    const elapsed = (performance.now() - start) / 1000;
    expect(resp.status).toBe(200);
    expect(elapsed).toBeLessThan(0.5);
    expect(createEscrow).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

});
