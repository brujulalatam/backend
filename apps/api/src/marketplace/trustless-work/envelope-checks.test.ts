import { Keypair, scValToNative, xdr } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ScVal } from '@/marketplace/stellar/soroban';
import type { EscrowRecord } from '@/marketplace/trustless-work/escrow-state';
import { NOTHING, payout, PaymentsWorld, PRICE } from '@test/support/payments';
import { escrowScVal, WASM_HASH } from '@test/support/trustless-work';

describe('what Trustless Work answers is checked before anyone signs', () => {
  const stranger = Keypair.random().publicKey();
  let world: PaymentsWorld;
  beforeEach(async () => {
    world = await PaymentsWorld.create();
  });
  afterEach(() => world.close());

  const refuses = async (id: string, step: string, reason: string) =>
    expect(await world.prepare(id, step)).toMatchObject({ status: 502, code: 'unexpected_transaction', data: { reason: expect.stringContaining(reason) } });

  it('refuses a deploy that pays somebody else', async () => {
    const id = await world.hire();
    world.tw.tamper = (request) => {
      // Swap the agent's payout account for another one inside the encoded escrow.
      const swapped = replaceBytes(Buffer.from(request.args[4]!.toXDR()), payout.rawPublicKey(), Keypair.fromPublicKey(stranger).rawPublicKey());
      request.args[4] = xdr.ScVal.fromXDR(swapped);
    };
    await refuses(id, 'deploy', 'receiver');
  });

  it.each([
    ['evidence', { evidence: 'ab'.repeat(32) }],
    ['the delivered status', { status: 'delivered' }],
  ])('refuses a contract created with %s before any delivery', async (_, milestone) => {
    const id = await world.hire();
    world.tw.tamper = (request) => {
      const escrow = scValToNative(request.args[4]!) as EscrowRecord[];
      Object.assign(escrow[0]!.milestones[0]!, milestone);
      request.args[4] = ScVal.vec([escrowScVal(escrow[0]!)]);
    };
    await refuses(id, 'deploy', 'a delivery nobody made');
  });

  it('refuses a deposit that authorises another transfer', async () => {
    const id = await world.hire();
    await world.step(id, 'deploy');
    world.tw.tamper = (request) => {
      if (request.transfer) request.transfer[1] = ScVal.address(stranger);
    };
    await refuses(id, 'fund', '');
  });

  it('refuses a call to another function or contract', async () => {
    const id = await world.delivered();
    world.tw.tamper = (request) => void (request.fn = 'release_funds');
    await refuses(id, 'approve', '');
    world.tw.tamper = (request) => void (request.contract = world.h.settings.trustlessWork.usdcContract);
    await refuses(id, 'approve', '');
  });

  it('never signs a split that is not the decided one', async () => {
    world.agent.mockResolvedValue(NOTHING);
    const id = await world.funded();
    world.tw.tamper = (request) => {
      if (request.fn !== 'resolve_dispute') return;
      request.args[2] = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: ScVal.address(stranger), val: ScVal.i128(PRICE) })]);
    };
    await world.execute(id);
    expect((await world.view(id)).status).toBe('disputed');
    expect(world.tw.balances.has(stranger)).toBe(false);
  });

  describe('with a list of the code a contract may run', () => {
    const KNOWN = WASM_HASH.toString('hex');
    beforeEach(() => void (world.h.settings.trustlessWork.wasmHashes = [KNOWN]));

    it('refuses to deploy any other', async () => {
      const id = await world.hire();
      world.h.settings.trustlessWork.wasmHashes = ['ff'.repeat(32)];
      await refuses(id, 'deploy', 'unknown contract code');
      world.h.settings.trustlessWork.wasmHashes = [KNOWN];
      expect((await world.prepare(id, 'deploy')).status).toBe(200);
    });

    it('never asks for the deposit when the contract runs other code than the deploy said', async () => {
      world.tw.code = Buffer.alloc(32, 1);
      const id = await world.hire();
      expect(await world.submit(id, await world.signed(id, 'deploy'))).toMatchObject({ status: 409, code: 'terms_changed', data: { different: 'code' } });
      expect((await world.prepare(id, 'fund')).code).toBe('terms_changed');
      world.tw.code = WASM_HASH;
      expect((await world.prepare(id, 'fund')).status).toBe(200);
    });

    it('waits for a node that has not seen the new contract yet', async () => {
      world.h.chain.rpcStub.getLedgerEntries.mockResolvedValueOnce({ latestLedger: 1, entries: [] });
      expect((await world.step(await world.hire(), 'deploy')).status).toBe('deployed');
    });
  });

  it('needs to know the code before it takes real money', () => {
    world.h.settings.stellar.network = 'public';
    expect(world.flow.enabled()).toBe(false);
    world.h.settings.trustlessWork.wasmHashes = [WASM_HASH.toString('hex')];
    expect(world.flow.enabled()).toBe(true);
  });
});

function replaceBytes(buffer: Buffer, from: Uint8Array, to: Uint8Array): Buffer {
  const at = buffer.indexOf(Buffer.from(from));
  if (at === -1) throw new Error('bytes not found');
  const out = Buffer.from(buffer);
  Buffer.from(to).copy(out, at);
  return out;
}
