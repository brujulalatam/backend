import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { X402Service } from '@/marketplace/x402/x402.service';
import { fakeEscrow, paidBy, paymentFor } from '@test/support/agents';
import { createApi, type Harness, newWallet } from '@test/support/app';
import { openEscrow } from '@test/support/deposit';

/** What every paid call shares, seen through the debates: the quote, who may pay, and whose escrow is spent. */
const orchestrator = Keypair.random();
const ENV = { ORCHESTRATOR_SECRET_KEY: orchestrator.secret() };
const PAID = {
  'POST /hires': { agent: 'writer', task: 'Write a note' },
  'POST /teams': { task: 'Write a note', capabilities: ['writing'] },
  'POST /debates': { question: 'SQL or NoSQL?' },
  'POST /messages': { task: 'Write a note' },
};

describe('paid calls', () => {
  let h: Harness;
  afterEach(() => h.close());

  const mine = newWallet();
  const theirs = newWallet();
  const debate = (wallet: string | undefined, escrowTaskId: string) =>
    h.call('POST /debates', { wallet, headers: paymentFor(escrowTaskId), body: PAID['POST /debates'] });

  async function setUp(entry: Record<string, unknown>) {
    h = await createApi({ env: ENV });
    return { ...fakeEscrow(h, entry), work: vi.spyOn(h.app.get(McpClient), 'executeTool').mockResolvedValue({ adr: 'done' }) };
  }

  it.each(Object.entries(PAID))('%s says its price to anyone', async (route, body) => {
    h = await createApi();
    h.mockRegistry([{ handle: 'writer', capabilities: ['writing'], rate_stroops: 1_000_000 }]);
    const { status, code, data, headers } = await h.call(route, { body });
    expect([status, code]).toEqual([402, 'payment_required']);
    expect(data.quote).toMatchObject({ payTo: h.settings.x402.escrowContract, token: h.settings.x402.usdcAddress, network: 'stellar:testnet' });
    expect(JSON.parse(Buffer.from(headers.get('payment-required')!, 'base64').toString())).toEqual(data.quote);
  });

  it('refuses a wallet nobody approved before looking at its payment', async () => {
    h = await createApi();
    h.access.refused.add(mine);
    const gate = vi.spyOn(h.app.get(X402Service), 'gate');
    for (const [route, body] of Object.entries(PAID)) {
      expect([route, (await h.call(route, { wallet: mine, headers: paymentFor(), body })).code]).toEqual([route, 'wallet_not_approved']);
    }
    expect(gate).not.toHaveBeenCalled();
  });

  it('asks for an approved wallet with the payments turned off too', async () => {
    h = await createApi({ env: { X402_ENABLED: 'false' } });
    h.access.refused.add(mine);
    for (const [route, body] of Object.entries(PAID)) {
      expect([route, (await h.call(route, { wallet: mine, body })).code]).toEqual([route, 'wallet_not_approved']);
      expect([route, (await h.call(route, { body })).code]).toEqual([route, 'wallet_session_required']);
    }
  });

  it('does not spend the escrow of somebody else', async () => {
    const { work, settle, refund } = await setUp(openEscrow('theirs', theirs, orchestrator.publicKey()));
    paidBy(h, mine);
    expect(await debate(mine, 'theirs')).toMatchObject({ status: 403, code: 'escrow_not_yours' });
    for (const spy of [work, settle, refund]) expect(spy).not.toHaveBeenCalled();
  });

  it('does not take a payment copied from somebody else, who can still use it', async () => {
    const { work } = await setUp(openEscrow('theirs', theirs, orchestrator.publicKey()));
    paidBy(h, theirs);
    expect(await debate(undefined, 'theirs')).toMatchObject({ status: 401, code: 'wallet_session_required' });
    expect(await debate(mine, 'theirs')).toMatchObject({ status: 403, code: 'payer_mismatch' });
    expect(work).not.toHaveBeenCalled();
    expect((await debate(theirs, 'theirs')).status).toBe(201);
  });

  it.each([
    ['escrow_wrong_agent', openEscrow('own', mine, mine)],
    ['escrow_closed', { ...openEscrow('own', mine, orchestrator.publicKey()), escrow_status: 'Settled' }],
    ['escrow_underfunded', openEscrow('own', mine, orchestrator.publicKey(), 3_000_000)],
    ['escrow_deadline_too_close', openEscrow('own', mine, orchestrator.publicKey(), 10_000_000, Math.trunc(Date.now() / 1000) + 30)],
    ['escrow_not_on_chain', { task_id: 'own', status: 'not_found' }],
  ])('refuses an escrow that cannot pay for it: %s', async (code, entry) => {
    const { work } = await setUp(entry);
    paidBy(h, mine);
    expect((await debate(mine, 'own')).code).toBe(code);
    expect(work).not.toHaveBeenCalled();
  });

  it('spends an escrow once, even with two good payments', async () => {
    const { work, settle } = await setUp(openEscrow('own', mine, orchestrator.publicKey()));
    paidBy(h, mine);
    expect(await debate(mine, 'own')).toMatchObject({ status: 201, data: { settlement_status: 'settled', escrow_task_id: 'own' } });
    expect(settle).toHaveBeenCalledWith(expect.anything(), 'own', 2_500_000);
    expect(await debate(mine, 'own')).toMatchObject({ status: 409, code: 'escrow_already_used' });
    expect(work).toHaveBeenCalledTimes(1);
  });
});
