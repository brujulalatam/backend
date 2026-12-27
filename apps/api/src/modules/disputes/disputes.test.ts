import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { client, payout, PaymentsWorld } from '@test/support/payments';
import { net } from '@test/support/trustless-work';

const REASON = 'The report compares two providers, not three';

describe('disputes', () => {
  let world: PaymentsWorld;
  let admin: string;
  beforeEach(async () => {
    world = await PaymentsWorld.create();
    admin = world.h.access.signInAdmin(7);
  });
  afterEach(() => world.close());

  const list = async (state = 'open') => (await world.h.call(`GET /disputes?state=${state}`, { token: admin })).data;
  const decide = (id: string, client_amount_usdc: string, token = admin, note = 'Two of three were covered') =>
    world.h.call(`POST /disputes/${id}/decision`, { token, body: { client_amount_usdc, note } });

  async function disputed(): Promise<string> {
    const id = await world.delivered();
    expect(await world.step(id, 'dispute', { reason: REASON })).toMatchObject({ status: 'disputed', dispute: { kind: 'quality', reason: REASON } });
    return id;
  }

  it('wait for an administrator, who splits the payment', async () => {
    const id = await disputed();
    expect(await world.keep()).toEqual({});
    expect(await list()).toMatchObject({ total: 1, items: [{ id }] });
    expect((await world.h.call(`GET /disputes/${id}`, { token: admin })).data).toMatchObject({ id, dispute: { reason: REASON } });

    const decided = await decide(id, '0.04');
    expect(decided).toMatchObject({ status: 200, data: { outcome: 'split', client_amount_usdc: '0.04', dispute: { note: 'Two of three were covered' } } });
    expect(world.tw.balances.get(client.publicKey())).toBe(9_000_000n + net(400_000n));
    expect(world.tw.balances.get(payout.publicKey())).toBe(net(600_000n));
    expect((await list()).items).toEqual([]);
    expect(await list('decided')).toMatchObject({ total: 1, items: [{ id }] });
    expect((await decide(id, '0.04')).code).toBe('wrong_state');
  });

  it.each([
    ['0.1', 'refunded'],
    ['0', 'paid'],
  ])('can give %s back: %s', async (amount, outcome) => {
    expect((await decide(await disputed(), amount)).data.outcome).toBe(outcome);
  });

  it('are closed to everyone else, and to amounts the payment does not hold', async () => {
    const id = await disputed();
    const person = world.h.access.signIn(8);
    expect((await world.h.call('GET /disputes', { token: person })).code).toBe('admin_required');
    expect((await decide(id, '0.1', person)).code).toBe('admin_required');
    expect((await decide(id, '0.1', world.h.tokenOf(client.publicKey()))).code).toBe('github_session_required');
    expect(await decide(id, '5')).toMatchObject({ status: 400, code: 'invalid_split', data: { balance_usdc: '0.1' } });
  });

  it('are only the ones a client opened', async () => {
    const id = await world.delivered();
    expect((await world.h.call(`GET /disputes/${id}`, { token: admin })).code).toBe('payment_not_found');
    const { status, data } = await world.prepare(id, 'dispute', { reason: 'bad' });
    expect(status).toBe(400);
    expect(data.errors).toMatchObject([{ field: 'reason' }]);
  });
});
