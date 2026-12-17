import { Address, FeeBumpTransaction, scValToBigInt, type Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { scString, scU64 } from '@/marketplace/stellar/scval-read';

/**
 * Reading what a client-signed escrow deposit really does before the server
 * submits it, so a task record can only be bound to an escrow the
 * authenticated wallet funded itself.
 *
 * The deposit is the transaction `/api/build-payment` and
 * `/api/build-payment-generic` hand out: one `invokeHostFunction` operation
 * calling `create_escrow(client, agent, amount, deadline, task_id)` on the
 * escrow contract. The contract calls `client.require_auth()` and refuses a
 * task id that already exists, so once such a transaction succeeds the
 * on-chain escrow for `task_id` belongs to `client`.
 */
export interface EscrowDeposit {
  /** The transaction's source account (the inner transaction's, for a fee bump). */
  source: string;
  client: string;
  agent: string;
  amountStroops: bigint;
  deadline: number;
  taskId: string;
}

export class NotAnEscrowDeposit extends Error {}

/**
 * Task ids the server issues: `uuid4().hex` from build-payment and
 * `x402-<12 hex>` from build-payment-generic. Only these are accepted for a
 * new deposit, so a client cannot pick an id that collides with a string the
 * server uses for something else (A2A conversation ids are namespaced with a
 * `:` and never match).
 */
const SERVER_TASK_ID = /^(?:[0-9a-f]{32}|x402-[0-9a-f]{12})$/;

export function isServerIssuedTaskId(taskId: string): boolean {
  return SERVER_TASK_ID.test(taskId);
}

/** Decode a signed envelope and return the `create_escrow` call it makes on `escrowContract`. */
export function readEscrowDeposit(signedXdr: string, passphrase: string, escrowContract: string): EscrowDeposit {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(signedXdr, passphrase);
  } catch (error) {
    throw new NotAnEscrowDeposit(`signed_xdr is not a valid transaction envelope (${(error as Error).message})`);
  }
  const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  if (tx.operations.length !== 1) {
    throw new NotAnEscrowDeposit('signed_xdr must contain exactly one operation, the escrow deposit');
  }
  const op = tx.operations[0]!;
  if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new NotAnEscrowDeposit('signed_xdr is not a contract call');
  }
  const call = op.func.invokeContract;
  const contract = Address.fromScAddress(call.contractAddress).toString();
  if (!escrowContract || contract !== escrowContract) {
    throw new NotAnEscrowDeposit('signed_xdr does not call the escrow contract');
  }
  if (call.functionName.toString() !== 'create_escrow' || call.args.length !== 5) {
    throw new NotAnEscrowDeposit('signed_xdr does not call create_escrow');
  }
  const [client, agent, amount, deadline, taskId] = call.args as [
    (typeof call.args)[number],
    (typeof call.args)[number],
    (typeof call.args)[number],
    (typeof call.args)[number],
    (typeof call.args)[number],
  ];
  try {
    if (amount.type !== 'scvI128') throw new Error('amount is not an i128');
    return {
      source: tx.source,
      client: Address.fromScVal(client).toString(),
      agent: Address.fromScVal(agent).toString(),
      amountStroops: scValToBigInt(amount),
      deadline: scU64(deadline),
      taskId: scString(taskId).toString('utf8'),
    };
  } catch (error) {
    throw new NotAnEscrowDeposit(`create_escrow arguments are malformed (${(error as Error).message})`);
  }
}
