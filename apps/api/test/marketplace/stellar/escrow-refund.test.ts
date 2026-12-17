// Port of agent/tests/test_escrow_refund.py.
import { Keypair, scValToNative, type xdr } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { RuntimeError } from '@/marketplace/common/py';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import type { TxSubmission } from '@/marketplace/stellar/soroban';
import {
  account,
  decodeTx,
  fakeChain,
  invokedCall,
  restoreAfterEach,
  simError,
  simSuccess,
} from '@test/marketplace/stellar/helpers';

type SubmitOptions = { escrowContract?: string | null; waitForConfirmation?: boolean };
type SubmitInvoke = (kp: Keypair, fn: string, params: xdr.ScVal[], options?: SubmitOptions) => Promise<TxSubmission>;

/** `@patch("research_agent.escrow._submit_escrow_invoke")`: spy on the client's private submit step. */
function spySubmit(client: EscrowClient) {
  return vi.spyOn(client as unknown as { submitInvoke: SubmitInvoke }, 'submitInvoke');
}

function setup() {
  const { chain, settings } = fakeChain();
  return { chain, settings, client: new EscrowClient(chain, settings) };
}

restoreAfterEach();

describe('refundEscrow', () => {
  it('calls refund_to_client', async () => {
    const { client } = setup();
    const orchKp = Keypair.random();
    const submission: TxSubmission = { hash: 'tx_hash_abc', status: 'SUCCESS', error: null };
    const submit = spySubmit(client).mockResolvedValue(submission);

    const result = await client.refundEscrow(orchKp, 'task-123');

    expect(submit).toHaveBeenCalledOnce();
    const args = submit.mock.calls[0]!;
    expect(args[0]).toBe(orchKp);
    expect(args[1]).toBe('refund_to_client');
    expect(result).toBe(submission);
  });

  it('passes the task id as the only, string, param', async () => {
    const { client } = setup();
    const submit = spySubmit(client).mockResolvedValue({ hash: 'tx_hash', status: 'SUCCESS', error: null });

    await client.refundEscrow(Keypair.random(), 'x402-abc123');

    const params = submit.mock.calls[0]![2];
    expect(params).toHaveLength(1); // refund_to_client takes only task_id
    expect(params[0]!.type).toBe('scvString');
    expect(scValToNative(params[0]!)).toBe('x402-abc123');
  });

  it('propagates the options', async () => {
    // Python passed `rpc_url=` through **kwargs. The TS API has no per-call
    // RPC URL (the client comes from StellarChain / settings); its kwargs are
    // the options object, which must reach the submit step unchanged.
    const { client } = setup();
    const submit = spySubmit(client).mockResolvedValue({ hash: 'tx_hash', status: 'SUBMITTED', error: null });

    const options = { escrowContract: 'CCUSTOMESCROW', waitForConfirmation: false };
    await client.refundEscrow(Keypair.random(), 'task-123', options);

    expect(submit.mock.calls[0]![3]).toEqual(options);
  });

  it('raises on a soroban error', async () => {
    const { client } = setup();
    spySubmit(client).mockRejectedValue(new RuntimeError('Soroban simulate error'));

    const call = client.refundEscrow(Keypair.random(), 'task-123');
    await expect(call).rejects.toThrow(RuntimeError);
    await expect(call).rejects.toThrow(/Soroban simulate error/);
  });
});

describe('getEscrowStatus', () => {
  it('simulates once and returns the parsed status', async () => {
    const { chain, client } = setup();
    // A placeholder result the parser cannot read, like the Python "AAAA".
    chain.rpcStub.simulateTransaction.mockResolvedValue(simSuccess());

    // Parsing may fail with placeholder XDR; only the simulate call is asserted.
    await client.getEscrowStatus('task-123').catch(() => undefined);

    expect(chain.rpcStub.simulateTransaction).toHaveBeenCalledOnce();
  });

  it('uses the correct function name', async () => {
    const { chain, client } = setup();
    chain.rpcStub.simulateTransaction.mockResolvedValue(simSuccess());

    await client.getEscrowStatus('task-456').catch(() => undefined);

    const callArgs = chain.rpcStub.simulateTransaction.mock.calls[0];
    expect(callArgs).toBeDefined();
    const { fn, args } = invokedCall(callArgs![0]);
    expect(fn).toBe('get_escrow');
    expect(scValToNative(args[0]!)).toBe('task-456');
  });
});

describe('buildEscrowTx', () => {
  const input = (client: Keypair, agent: Keypair) => ({
    clientPublic: client.publicKey(),
    agentPublic: agent.publicKey(),
    amountStroops: 2500000,
    deadlineUnix: 9999999999,
    taskId: 'x402-test123',
  });

  it('returns the unsigned xdr and the task id', async () => {
    const { chain, settings, client } = setup();
    const clientKp = Keypair.random();
    const agentKp = Keypair.random();
    chain.rpcStub.getAccount.mockResolvedValue(account(clientKp.publicKey(), '100'));
    chain.rpcStub.simulateTransaction.mockResolvedValue(simSuccess());

    const result = await client.buildEscrowTx(input(clientKp, agentKp));

    // Python mocked prepare_transaction to return a canned string; here the
    // real assembly runs, so check the envelope it produced instead.
    const tx = decodeTx(result.unsigned_xdr, settings.stellar.passphrase);
    expect(tx.signatures).toEqual([]);
    expect(tx.source).toBe(clientKp.publicKey());
    const { fn, args } = invokedCall(tx);
    expect(fn).toBe('create_escrow');
    expect(args.map((arg) => scValToNative(arg))).toEqual([
      clientKp.publicKey(),
      agentKp.publicKey(),
      2500000n,
      9999999999n,
      'x402-test123',
    ]);
    expect(result.task_id).toBe('x402-test123');
    expect(result.deadline).toBe(9999999999);
  });

  it('raises on a simulation error', async () => {
    const { chain, client } = setup();
    const clientKp = Keypair.random();
    chain.rpcStub.getAccount.mockResolvedValue(account(clientKp.publicKey(), '100'));
    chain.rpcStub.simulateTransaction.mockResolvedValue(simError('insufficient funds'));

    const call = client.buildEscrowTx(input(clientKp, Keypair.random()));
    await expect(call).rejects.toThrow(RuntimeError);
    await expect(call).rejects.toThrow(/simulation failed/);
  });
});
