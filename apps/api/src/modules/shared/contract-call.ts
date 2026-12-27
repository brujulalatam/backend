import { ApiError, doc, link, unixTime } from '@brujula/http';
import { z } from 'zod';
import { errorMessage } from '@/marketplace/common/py';
import { ContractCallError, type ContractKind, type ContractsV2 } from '@/marketplace/stellar/v2/contracts-v2';
import type { StoredEvent } from '@/marketplace/store/escrow-v2-store';
import type { explorer } from '@/modules/shared/explorer';
import { contractId, transactionHash, WALLET_EXAMPLE } from '@/modules/shared/fields';

/** A transaction for a wallet to sign. */
export interface UnsignedTransaction {
  unsigned_xdr: string;
  contract_id: string;
  function: string;
  source: string;
  network_passphrase: string;
  other_signers: string[];
}

export const UnsignedTransactionSchema = z
  .object({
    unsigned_xdr: doc(z.string(), 'The transaction to sign: base64 of its envelope.', 'AAAAAgAAAADg3G3hclysZlFitS+s5zWyiiJD5B0STWy5LXCj6i5yxQ…'),
    contract_id: contractId('The contract it calls.'),
    function: doc(z.string(), 'The function of the contract it calls.', 'create_escrow'),
    source: doc(z.string(), 'The account that has to sign it.', WALLET_EXAMPLE),
    network_passphrase: doc(z.string(), 'The network it is for. A wallet must refuse it on any other.', 'Test SDF Network ; September 2015'),
    other_signers: doc(z.array(z.string()), 'Others who have to sign a part of it before it is sent.', [WALLET_EXAMPLE]),
  })
  .meta({ id: 'UnsignedTransaction' }) satisfies z.ZodType<UnsignedTransaction>;

/** Prepares a call for `source` to sign. What the contract would refuse is known here, before anybody signs. */
export async function prepareCall(
  contracts: ContractsV2,
  kind: ContractKind,
  fn: string,
  args: Record<string, unknown>,
  source: string,
): Promise<UnsignedTransaction> {
  const call = await contracts.build(kind, fn, args, source).catch((cause: unknown) => {
    if (cause instanceof ApiError) throw cause;
    const refused = cause instanceof ContractCallError ? cause.contractError : null;
    if (refused) throw new ApiError('contract_refused', { cause, data: { reason: refused } });
    throw new ApiError('transaction_not_built', { cause, data: { reason: errorMessage(cause) } });
  });
  return {
    unsigned_xdr: call.xdr,
    contract_id: call.contract_id,
    function: call.function,
    source: call.source,
    network_passphrase: call.network_passphrase,
    other_signers: call.other_signers,
  };
}

/** Something a contract said, as it was read from the network. */
export interface ChainEvent extends StoredEvent {
  tx_url: string;
}

export const ChainEventSchema = z
  .object({
    event_id: doc(z.string(), 'Its id on the network.', '0008124518330368-0000000001'),
    contract_id: contractId('The contract that said it.'),
    ledger: doc(z.number().int(), 'The ledger it is in.', 1_891_234),
    closed_at: unixTime('When that ledger closed.'),
    tx_hash: transactionHash('The transaction that caused it.'),
    name: doc(z.string(), 'What happened.', 'EscrowFunded'),
    task_id: doc(z.string(), 'The task it is about, or empty.', 'v2-3f9c1b2a7d45'),
    handle: doc(z.string(), 'The agent it is about, or empty.', 'research-agent'),
    body: doc(z.record(z.string(), z.unknown()), 'What the event carries, as the contract names it.', { amount: '15000000' }),
    tx_url: link('The transaction in an explorer.'),
  })
  .meta({ id: 'ChainEvent' }) satisfies z.ZodType<ChainEvent>;

export const chainEvent = (event: StoredEvent, pages: ReturnType<typeof explorer>): ChainEvent => ({ ...event, tx_url: pages.tx(event.tx_hash) });
