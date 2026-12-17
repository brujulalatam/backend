import { Account, Address, Contract, type Keypair, nativeToScVal, TransactionBuilder } from '@stellar/stellar-sdk';

/**
 * A signed `create_escrow(client, agent, amount, deadline, task_id)` deposit,
 * as the dashboard sends to `/api/submit-payment` after signing the
 * transaction `/api/build-payment` built. Every field can be bent for the
 * attack cases.
 */
export function signedDeposit(options: {
  signer: Keypair;
  passphrase: string;
  contract: string;
  taskId: string;
  agent: string;
  amountStroops?: bigint;
  deadline?: number;
  /** The `client` argument; the signer by default. */
  client?: string;
  /** The transaction source; the signer by default. */
  source?: string;
  fn?: string;
}): string {
  const client = options.client ?? options.signer.publicKey();
  const op = new Contract(options.contract).call(
    options.fn ?? 'create_escrow',
    new Address(client).toScVal(),
    new Address(options.agent).toScVal(),
    nativeToScVal(options.amountStroops ?? 10_000_000n, { type: 'i128' }),
    nativeToScVal(options.deadline ?? Math.trunc(Date.now() / 1000) + 300, { type: 'u64' }),
    nativeToScVal(options.taskId, { type: 'string' }),
  );
  const tx = new TransactionBuilder(new Account(options.source ?? options.signer.publicKey(), '0'), {
    fee: '100',
    networkPassphrase: options.passphrase,
  })
    .addOperation(op)
    .setTimeout(300)
    .build();
  tx.sign(options.signer);
  return tx.toXDR();
}

/** What `EscrowClient.getEscrowStatus` returns for an open escrow. */
export function openEscrow(taskId: string, client: string, agent: string, amountStroops = 10_000_000, deadline?: number) {
  return {
    task_id: taskId,
    status: 'found',
    escrow_status: 'Created',
    client,
    agent,
    amount_stroops: amountStroops,
    amount: (amountStroops / 10_000_000).toFixed(7),
    deadline: deadline ?? Math.trunc(Date.now() / 1000) + 600,
  };
}
