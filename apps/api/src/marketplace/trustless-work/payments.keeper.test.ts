import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { client, NOTHING, OUTPUT, payout, PaymentsWorld, PRICE, resolver } from '@test/support/payments';
import { net } from '@test/support/trustless-work';

describe('what happens to a payment with nobody looking', () => {
  let world: PaymentsWorld;
  beforeEach(async () => {
    world = await PaymentsWorld.create();
  });
  afterEach(() => world.close());

  /** The run fails, and its refund is cut short after opening the dispute. */
  async function cutShort(id: string): Promise<void> {
    world.agent.mockResolvedValue(NOTHING);
    world.tw.down.add('resolve_dispute');
    expect((await world.execute(id)).status).toBe('disputed');
    world.tw.down.clear();
  }

  describe('the money goes back', () => {
    it.each([
      ['the agent throws', () => world.agent.mockRejectedValue(new Error('pod down'))],
      ['the agent answers nothing', () => world.agent.mockResolvedValue(NOTHING)],
      ['the agent answers an error message', () => world.agent.mockResolvedValue({ output: 'Error: no model available', status: 'completed' })],
    ])('when %s', async (_, fail) => {
      fail();
      const result = await world.execute(await world.funded());
      expect(result).toMatchObject({ status: 'resolved', outcome: 'refunded', output: null, dispute: { kind: 'agent_failed' } });
      expect(world.tw.balances.get(client.publicKey())).toBe(9_000_000n + net(PRICE));
      expect(world.tw.balances.get(payout.publicKey())).toBe(0n);
    });

    it('when the deadline passes', async () => {
      const id = await world.funded();
      expect(await world.keep()).toEqual({});
      await world.store.update(id, { deadline: 1 });
      expect(await world.keep()).toEqual({ [id]: 'refunded' });
      expect(await world.view(id)).toMatchObject({ outcome: 'refunded', dispute: { kind: 'deadline' } });
      expect((await world.call('POST', `/${id}/execute`)).status).toBe(409);
    });

    it('when the refund was cut short after opening the dispute', async () => {
      const id = await world.funded();
      await cutShort(id);
      expect(await world.keep()).toEqual({ [id]: 'refunded' });
    });

    it('and no dispute is opened that cannot be resolved', async () => {
      const id = await world.funded();
      await world.store.update(id, { deadline: 1 });
      vi.stubEnv('TRUSTLESS_WORK_RESOLVER_SECRET_KEY', Keypair.random().secret());
      expect(await world.keep()).toEqual({});
      expect((await world.view(id)).status).toBe('funded');
      vi.stubEnv('TRUSTLESS_WORK_RESOLVER_SECRET_KEY', resolver.secret());
      expect(await world.keep()).toEqual({ [id]: 'refunded' });
    });

    it('but never after the delivery is on the contract', async () => {
      const id = await world.delivered();
      await world.store.update(id, { deadline: 1 });
      expect(await world.keep()).toEqual({});
      expect((await world.flow.settle(id, 'deadline', (balance) => balance)).status).toBe('delivered');
    });
  });

  it('works on the payment as it is now, not as the list had it', async () => {
    const id = await world.funded();
    const listed = (await world.store.get(id))!;
    // The run fails while the keeper is busy with other payments.
    await cutShort(id);
    expect(await world.flow.advance(listed, async () => true)).toBe('refunded');
    expect(await world.store.get(id)).toMatchObject({ dispute_kind: 'agent_failed', funded_at: listed.funded_at });
  });

  it('starts the agent when the client paid and left', async () => {
    const id = await world.funded();
    await world.store.update(id, { funded_at: 1 });
    expect(await world.keep()).toEqual({ [id]: 'started' });
    await vi.waitFor(async () => expect((await world.view(id)).status).toBe('delivered'));
  });

  it('does not run an agent for a wallet that lost its access', async () => {
    const id = await world.funded();
    await world.store.update(id, { funded_at: 1 });
    world.h.access.refused.add(client.publicKey());
    expect(await world.keep()).toEqual({});
    expect(world.agent).not.toHaveBeenCalled();
  });

  it('finishes a delivery Stellar did not take the first time', async () => {
    const id = await world.funded();
    await world.store.update(id, { work: 'running', output: OUTPUT, evidence_hash: 'ab'.repeat(32), evidence_json: '{}' });
    expect(await world.keep()).toEqual({ [id]: 'delivered' });
  });

  it('leaves a silent client alone unless paying after the review is on', async () => {
    const id = await world.delivered();
    await world.store.update(id, { delivered_at: 1 });
    expect(await world.keep()).toEqual({});
    // It takes nobody's turn: refunds go first however many clients never answer.
    expect(await world.store.dueForKeeper(0, 10, false)).toEqual([]);
    expect((await world.view(id)).review_ends_at).toBeNull();
    world.h.settings.trustlessWork.releaseAfterReview = true;
    expect(await world.keep()).toEqual({ [id]: 'paid' });
    expect(world.tw.balances.get(payout.publicKey())).toBe(net(PRICE));
    expect(await world.view(id)).toMatchObject({ outcome: 'paid', dispute: { kind: 'review_elapsed' } });
  });

  it('never takes a dispute the client opened on the contract for its own', async () => {
    const id = await world.funded();
    // The server was about to pay the agent, and the client's dispute landed first.
    await world.store.update(id, { dispute_kind: 'review_elapsed' });
    world.tw.disputeDirectly((await world.view(id)).contract_id);
    expect(await world.keep()).toEqual({});
    expect(await world.view(id)).toMatchObject({ status: 'disputed', dispute: { kind: 'quality' } });
  });
});
