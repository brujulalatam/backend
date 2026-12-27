import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { sendTransaction, TRANSACTIONS } from '@/modules/transactions/transactions.docs';
import { TransactionsService } from '@/modules/transactions/transactions.service';

const ON_STELLAR = 'Transactions are on Stellar: look them up by their hash in an explorer.';

@UnavailableActions({ list: ON_STELLAR, get: ON_STELLAR, update: ON_STELLAR, remove: ON_STELLAR })
@ApiResource(TRANSACTIONS)
export class TransactionsController {
  constructor(private readonly transactions: TransactionsService) {}

  @ApiEndpoint(sendTransaction)
  send(@Input() { body }: InputOf<typeof sendTransaction>) {
    return this.transactions.send(body.signed_xdr);
  }
}
