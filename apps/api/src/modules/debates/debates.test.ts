import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { fakeEscrow, paidBy, paymentFor } from '@test/support/agents';
import { createApi, type Harness, newWallet } from '@test/support/app';
import { openEscrow } from '@test/support/deposit';

describe('debates', () => {
  let h: Harness;
  afterEach(() => h.close());
  const body = { question: 'SQL or NoSQL?' };

  it('answers what the agents concluded', async () => {
    h = await createApi({ env: { X402_ENABLED: 'false' } });
    const work = vi.spyOn(h.app.get(McpClient), 'executeTool').mockResolvedValue({ adr: 'Use Postgres' });
    expect(await h.call('POST /debates', { wallet: newWallet(), body })).toMatchObject({
      status: 201,
      data: { question: body.question, result: { adr: 'Use Postgres' }, escrow_task_id: null, settlement: null, settlement_status: 'pending' },
    });
    expect(work).toHaveBeenCalledWith('adr-moderator.debate', body, 180);
    expect((await h.call('POST /debates', { wallet: newWallet(), body: { question: ' ' } })).code).toBe('invalid_input');
  });

  it.each([
    ['fails', () => Promise.reject(new Error('moderator down'))],
    ['answers something else', () => Promise.resolve('not a result')],
  ])('gives the money back when it %s', async (_, answer) => {
    const orchestrator = Keypair.random();
    h = await createApi({ env: { ORCHESTRATOR_SECRET_KEY: orchestrator.secret() } });
    const wallet = newWallet();
    const { settle } = fakeEscrow(h, openEscrow('own', wallet, orchestrator.publicKey()));
    paidBy(h, wallet);
    vi.spyOn(h.app.get(McpClient), 'executeTool').mockImplementation(answer);
    expect(await h.call('POST /debates', { wallet, body, headers: paymentFor('own') })).toMatchObject({
      status: 502,
      code: 'agent_failed',
      data: { escrow_task_id: 'own', refund: { tx: 'e'.repeat(64), status: 'SUCCESS' } },
    });
    expect(settle).not.toHaveBeenCalled();
  });
});
