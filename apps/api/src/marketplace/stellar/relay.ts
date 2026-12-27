import { ApiError, attempt } from '@brujula/http';
import { FeeBumpTransaction, type Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { errorMessage } from '@/marketplace/common/py';
import type { SorobanRpc } from '@/marketplace/stellar/chain';
import { waitForTxConfirmation } from '@/marketplace/stellar/soroban';

/** A transaction a wallet signed, and the account it goes out from. */
export function readSigned(signedXdr: string, passphrase: string): { envelope: Transaction | FeeBumpTransaction; source: string } {
  const envelope = attempt(() => TransactionBuilder.fromXDR(signedXdr, passphrase));
  if (!envelope) throw new ApiError('unknown_transaction');
  const source = envelope instanceof FeeBumpTransaction ? envelope.innerTransaction.source : envelope.source;
  return { envelope, source };
}

/** Sends it and waits. `confirmed` is false when the network has not answered yet: it may still go through. */
export async function sendSigned(
  server: SorobanRpc,
  envelope: Transaction | FeeBumpTransaction,
  timeoutSeconds = 60,
): Promise<{ hash: string; confirmed: boolean }> {
  const sent = await server.sendTransaction(envelope).catch((cause: unknown) => {
    throw new ApiError('transaction_not_sent', { cause, data: { reason: errorMessage(cause) } });
  });
  if (sent.status === 'ERROR') {
    throw new ApiError('transaction_not_sent', { data: { hash: sent.hash, reason: sent.errorResult?.toXDR('base64') ?? 'refused' } });
  }
  const { status, error } = await waitForTxConfirmation(server, sent.hash, timeoutSeconds);
  if (status === 'FAILED') throw new ApiError('transaction_failed', { data: { hash: sent.hash, reason: error } });
  return { hash: sent.hash, confirmed: status === 'SUCCESS' };
}
