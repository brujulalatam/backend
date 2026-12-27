import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { newWallet } from '@test/support/app';
import { AGENT, client, OUTPUT, payout, PaymentsWorld, platform, PRICE, provider, resolver } from '@test/support/payments';
import { API_KEY, net } from '@test/support/trustless-work';

describe('payments', () => {
  let world: PaymentsWorld;
  beforeEach(async () => {
    world = await PaymentsWorld.create();
  });
  afterEach(() => world.close());

  describe('from hiring to payout', () => {
    it('is deployed, funded, delivered, approved and released with the client signing four times', async () => {
      const { tw } = world;
      const id = await world.hire();
      expect(await world.view(id)).toMatchObject({ status: 'draft', amount_usdc: '0.1', contract_id: null, stale: false });

      const deployed = await world.step(id, 'deploy');
      expect(deployed.status).toBe('deployed');
      const { escrow } = tw.contracts.get(deployed.contract_id)!;
      expect(escrow).toMatchObject({
        engagement_id: id,
        amount: PRICE,
        platform_fee: 0,
        roles: {
          approver: client.publicKey(),
          release_signer: client.publicKey(),
          service_provider: provider.publicKey(),
          receiver: payout.publicKey(),
          dispute_resolver: resolver.publicKey(),
          platform: platform.publicKey(),
        },
      });
      // The job is between the client and the agent: it is never written on Stellar.
      expect(JSON.stringify([escrow.title, escrow.description, escrow.milestones])).not.toContain('payment providers');

      const paid = await world.step(id, 'fund');
      expect(paid.status).toBe('funded');
      expect(paid.deadline - paid.funded_at).toBe(3600);
      expect(tw.balances.get(client.publicKey())).toBe(9_000_000n);

      const delivered = await world.execute(id);
      expect(delivered).toMatchObject({ status: 'delivered', work: 'delivered', output: OUTPUT });
      expect(tw.contracts.get(deployed.contract_id)!.escrow.milestones[0]!.evidence).toBe(delivered.evidence_hash);
      const evidence = (await world.h.call(`GET /payments/${id}/evidence`)).data;
      expect(evidence).toMatchObject({ valid: true, on_chain_hash: delivered.evidence_hash });
      expect(evidence.checks.filter(({ passed }: { passed: boolean }) => !passed)).toEqual([]);

      expect((await world.step(id, 'approve')).status).toBe('approved');
      const released = await world.step(id, 'release');
      expect(released).toMatchObject({ status: 'released', outcome: 'paid' });
      expect(tw.balances.get(payout.publicKey())).toBe(net(PRICE));
      expect(released.transactions.map(({ step }: { step: string }) => step)).toEqual(['deploy', 'fund', 'deliver', 'approve', 'release']);
      // The server signed the delivery and nothing else.
      expect(tw.sent.filter((entry) => !entry.endsWith(client.publicKey()))).toEqual([`change_milestone_status:${provider.publicKey()}`]);
    });

    it('runs the agent once', async () => {
      const id = await world.delivered();
      expect(await world.call('POST', `/${id}/execute`)).toMatchObject({ status: 409, code: 'wrong_state' });
      expect(world.agent).toHaveBeenCalledTimes(1);
    });

    it('gives the files of the delivery to its client', async () => {
      const id = await world.funded();
      expect((await world.call('GET', `/${id}/package`)).code).toBe('delivery_not_found');
      await world.execute(id);
      const file = await world.h.send(`GET /payments/${id}/package`, { wallet: client.publicKey() });
      expect(file.headers.get('content-type')).toBe('application/zip');
      expect(Buffer.from(await file.arrayBuffer()).subarray(0, 2).toString()).toBe('PK');
      expect((await world.h.call(`GET /payments/${id}/package`, { wallet: newWallet() })).code).toBe('payment_not_found');
    });

    it('keeps what the agents are writing out of the stream', async () => {
      vi.spyOn(world.h.app.get(McpClient), 'streamA2aMessage').mockImplementation(async function* () {
        // mcp-meta sends the progress of every running job to every listener.
        yield { event: 'progress', data: { content: "somebody else's draft" } };
        yield { event: 'result', data: { artifacts: [{ parts: [{ text: OUTPUT }] }] } };
      } as never);
      const events = await world.events(await world.funded('adr-debate'));
      expect(JSON.stringify(events)).not.toContain('draft');
      expect(events.map(({ type, data }) => (type === 'log' ? (data as { stage: string }).stage : type))).toEqual(['working', 'recording', 'complete']);
    });

    it('refuses a step out of order', async () => {
      const id = await world.hire();
      expect(await world.prepare(id, 'fund')).toMatchObject({ status: 409, code: 'wrong_state', data: { payment_status: 'draft' } });
      await world.step(id, 'deploy');
      await world.step(id, 'fund');
      // A second deposit would be locked in the contract.
      expect((await world.prepare(id, 'fund')).code).toBe('wrong_state');
      expect((await world.prepare(id, 'approve')).code).toBe('wrong_state');
    });

    it('answers what it last knew when Stellar cannot be read, and says so', async () => {
      const id = await world.funded();
      world.h.chain.rpcStub.simulateTransaction.mockRejectedValue(new Error('the node is down'));
      expect(await world.view(id)).toMatchObject({ status: 'funded', stale: true });
    });
  });

  describe('what a client sends twice', () => {
    async function deployed(): Promise<string> {
      const id = await world.hire();
      await world.step(id, 'deploy');
      return id;
    }

    it('relays one deposit, even when two were prepared', async () => {
      const id = await deployed();
      const [first, second] = [await world.signed(id, 'fund'), await world.signed(id, 'fund')];
      expect((await world.submit(id, first)).data.status).toBe('funded');
      expect(await world.submit(id, second)).toMatchObject({ status: 409, code: 'wrong_state' });
      expect(world.tw.balances.get(client.publicKey())).toBe(9_000_000n);
    });

    it('relays one deposit when both arrive at once', async () => {
      const id = await deployed();
      const both = [await world.signed(id, 'fund'), await world.signed(id, 'fund')];
      const answers = await Promise.all(both.map((signed) => world.submit(id, signed)));
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
      expect(world.tw.balances.get(client.publicKey())).toBe(9_000_000n);
    });

    it('delivers while the client sends an old deposit over and over', async () => {
      const id = await deployed();
      const [first, old] = [await world.signed(id, 'fund'), await world.signed(id, 'fund')];
      await world.submit(id, first);
      let working = true;
      const answers = new Set<string>();
      const flood = (async () => {
        for (let sent = 0; working && sent < 15; sent++) answers.add((await world.submit(id, old)).code);
      })();
      expect(await world.execute(id)).toMatchObject({ status: 'delivered' });
      working = false;
      await flood;
      expect([...answers]).toEqual(['wrong_state']);
    });

    it('makes a delivery wait for its turn instead of failing', async () => {
      const id = await world.funded();
      const flow = world.flow as unknown as { exclusive(id: string, action: () => Promise<void>): Promise<void> };
      let free = () => {};
      const first = flow.exclusive(id, () => new Promise((_, reject) => (free = () => reject(new Error('the one before failed')))));
      const delivery = world.execute(id);
      await vi.waitFor(() => expect(world.agent).toHaveBeenCalled());
      free();
      await expect(first).rejects.toThrow('the one before failed');
      expect(await delivery).toMatchObject({ status: 'delivered' });
    });

    it('answers with the payment when the same transaction comes again', async () => {
      const id = await deployed();
      const signed = await world.signed(id, 'fund');
      await world.submit(id, signed);
      expect((await world.submit(id, signed)).data.status).toBe('funded');
      // The same, when the server never learned that it landed.
      const sent = (await world.store.txs(id)).find((tx) => tx.step === 'fund' && tx.status === 'success')!;
      await world.store.markTx(sent.hash, 'built' as never);
      expect((await world.submit(id, signed)).data.status).toBe('funded');
      expect(world.tw.balances.get(client.publicKey())).toBe(9_000_000n);
    });
  });

  describe('who can do what', () => {
    it('only relays transactions prepared for that payment', async () => {
      const [mine, other] = [await world.hire(), await world.hire()];
      const { unsigned_xdr: unsigned } = (await world.prepare(other, 'deploy')).data;
      expect((await world.submit(mine, world.sign(unsigned))).code).toBe('unknown_transaction');
      expect((await world.submit(other, unsigned)).code).toBe('not_signed');
      expect((await world.submit(other, 'AAAA')).code).toBe('unknown_transaction');
      expect((await world.submit(other, world.sign(unsigned, Keypair.random()))).status).toBe(502);
      expect(world.tw.sent).toEqual([]);
    });

    it('shows a payment to its client only', async () => {
      const id = await world.hire();
      const stranger = { publicKey: newWallet() };
      expect((await world.call('GET', `/${id}`, undefined, stranger)).code).toBe('payment_not_found');
      expect((await world.call('POST', `/${id}/transactions`, { step: 'deploy' }, stranger)).code).toBe('payment_not_found');
      expect((await world.call('GET', '', undefined, stranger)).data).toMatchObject({ total: 0, items: [] });
      expect((await world.call('GET')).data).toMatchObject({ total: 1, items: [{ id }] });
      expect((await world.call('GET', '?status=funded')).data.total).toBe(0);
      expect((await world.h.call(`GET /payments/${id}`)).status).toBe(401);
    });

    it('asks for an approved wallet, enough USDC and an agent it can deliver for', async () => {
      const { balances } = world.tw;
      const hire = async (agent = AGENT) => (await world.call('POST', '', { agent, task: 'Anything' })).code;
      balances.set(client.publicKey(), PRICE - 1n);
      expect(await hire()).toBe('insufficient_usdc');
      balances.set(client.publicKey(), null);
      expect(await hire()).toBe('insufficient_usdc');
      balances.set(client.publicKey(), PRICE);
      balances.set(payout.publicKey(), null);
      expect(await hire()).toBe('agent_cannot_receive');
      expect(await hire('unknown')).toBe('agent_unavailable');
      world.h.access.refused.add(client.publicKey());
      expect(await hire()).toBe('wallet_not_approved');
    });

    it('never tells its secrets', async () => {
      const { data } = await world.h.call('GET /payments/config');
      expect(data).toMatchObject({ enabled: true, agents: ['adr-debate', AGENT], resolver: resolver.publicKey() });
      for (const secret of [API_KEY, resolver.secret(), provider.secret()]) expect(JSON.stringify(data)).not.toContain(secret);
    });

    it('is off, and says so, until the server is configured', async () => {
      await world.close();
      world = await PaymentsWorld.create({ TRUSTLESS_WORK_API_KEY: undefined });
      expect((await world.h.call('GET /payments/config')).data).toMatchObject({ enabled: false, agents: [] });
      expect(await world.call('POST', '', { agent: AGENT, task: 'Anything' })).toMatchObject({ status: 503, code: 'not_configured' });
    });
  });
});
