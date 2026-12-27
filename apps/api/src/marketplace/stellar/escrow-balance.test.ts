import { Keypair, type Transaction, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { account, fakeChain } from '@test/support/stellar';

/**
 * The old escrow in XLM (a claimable balance). Horizon answers what the network returns for one that was created,
 * and the id of the balance is read from there.
 */

/** What Horizon answers for a successful single-op CreateClaimableBalance submission. */
function horizonCreateResult(tx: Transaction): { hash: string; result_xdr: string } {
  const balanceId = xdr.ClaimableBalanceId.fromXdr(tx.getClaimableBalanceId(0), 'hex');
  const result = new xdr.TransactionResult({
    feeCharged: 100n,
    result: xdr.TransactionResultResult.txSuccess([
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.createClaimableBalance(
          xdr.CreateClaimableBalanceResult.createClaimableBalanceSuccess(balanceId),
        ),
      ),
    ]),
    ext: xdr.TransactionResultExt.v0(),
  });
  return { hash: Buffer.from(tx.hash()).toString('hex'), result_xdr: result.toXdr('base64') };
}

describe('escrow creation (Horizon faked)', () => {
  it('creates an escrow', async () => {
    const { chain, settings } = fakeChain();
    const orchestratorKp = Keypair.random();
    const agentKp = Keypair.random();
    chain.horizonStub.loadAccount.mockResolvedValue(account(orchestratorKp.publicKey(), '1'));
    chain.horizonStub.submitTransaction.mockImplementation(async (tx: Transaction) => horizonCreateResult(tx));

    const deadline = Math.trunc(Date.now() / 1000) + 300;
    const { balanceId } = await new EscrowClient(chain, settings).createEscrow(
      orchestratorKp,
      agentKp.publicKey(),
      '1.0',
      deadline,
    );

    expect(balanceId).not.toBeNull();
    expect(balanceId.length).toBeGreaterThan(0);

    // The id is the one the network assigns (and Horizon lists), and the
    // transaction carries the two claimants create_escrow documents: the agent
    // before the deadline, the orchestrator only after it.
    const tx = chain.horizonStub.submitTransaction.mock.calls[0]![0] as Transaction;
    expect(balanceId).toBe(tx.getClaimableBalanceId(0));
    expect(tx.signatures).toHaveLength(1);
    const op = tx.operations[0]!;
    expect(op.type).toBe('createClaimableBalance');
    if (op.type !== 'createClaimableBalance') return;
    expect(op.amount).toBe('1.0000000');
    expect(op.asset.isNative()).toBe(true);
    const [agentClaimant, orchClaimant] = op.claimants;
    expect(agentClaimant!.destination).toBe(agentKp.publicKey());
    expect(agentClaimant!.predicate.type).toBe('claimPredicateBeforeAbsoluteTime');
    expect(agentClaimant!.predicate.type === 'claimPredicateBeforeAbsoluteTime' && agentClaimant!.predicate.absBefore).toBe(
      BigInt(deadline),
    );
    expect(orchClaimant!.destination).toBe(orchestratorKp.publicKey());
    expect(orchClaimant!.predicate.type).toBe('claimPredicateNot');
  });

});
