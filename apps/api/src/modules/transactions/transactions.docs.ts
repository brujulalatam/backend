import { defineEndpoint, PUBLIC } from '@brujula/http';
import { SignedBody } from '@/modules/shared/fields';
import { SentTransactionSchema } from '@/modules/transactions/transactions.schemas';

export const TRANSACTIONS = {
  path: 'transactions',
  title: 'Transactions',
  description: 'Sends to Stellar what a wallet signed: the steps of `/api/v2/escrows` and the changes of `/api/v2/agents`.',
};

export const sendTransaction = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Send a signed transaction',
  description:
    'Sends it and waits for the network. Anyone can send one: what it can do depends on its signatures and on the contract, not on who sends it. Only calls to the contracts of `GET /api/v2/escrows/config` are sent.',
  access: PUBLIC,
  limit: '30/minute',
  body: SignedBody,
  answer: SentTransactionSchema,
  success: 'created',
  message: 'The network confirmed the transaction',
  errors: ['unknown_transaction', 'not_signed', 'not_configured', 'transaction_not_sent', 'transaction_failed', 'unconfirmed'],
});
