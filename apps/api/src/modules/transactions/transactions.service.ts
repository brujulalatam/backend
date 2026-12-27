import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import { errorMessage } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { EscrowEventIndexer } from '@/marketplace/escrow-v2/event-indexer';
import { ContractsV2 } from '@/marketplace/stellar/v2/contracts-v2';
import { explorer } from '@/modules/shared/explorer';
import type { SentTransaction } from '@/modules/transactions/transactions.interfaces';

@Injectable()
export class TransactionsService {
  constructor(
    private readonly contracts: ContractsV2,
    private readonly indexer: EscrowEventIndexer,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async send(signedXdr: string): Promise<SentTransaction> {
    const { tx, kind, fn } = this.contracts.parseSignedCall(signedXdr);
    const { hash, status, error, result } = await this.contracts.send(tx, kind, fn).catch((cause: unknown) => {
      throw new ApiError('transaction_not_sent', { cause, data: { reason: errorMessage(cause) } });
    });
    if (status === 'FAILED') throw new ApiError('transaction_failed', { data: { hash, reason: error } });
    if (status !== 'SUCCESS') throw new ApiError('unconfirmed', { data: { hash } });
    // So whoever asks for the escrow next sees what this did, without waiting for the next round.
    void this.indexer.runCycle();
    return { hash, contract: kind, function: fn, result: result ?? null, tx_url: explorer(this.settings.stellar.network).tx(hash) };
  }
}
