import { ADMIN } from '@brujula/code-review';
import { defineEndpoint, pageSchema } from '@brujula/http';
import { DecisionBody, DisputeParams, DisputesQuery } from '@/modules/disputes/disputes.schemas';
import { PaymentDetailSchema } from '@/modules/payments/payments.schemas';

export const DISPUTES = {
  path: 'disputes',
  title: 'Disputes',
  description: 'The payments whose client rejected the delivery. An administrator reads both sides and splits the money. Everything else settles on its own.',
};

export const listDisputes = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See the disputes',
  description: 'With what was asked, what was delivered and what the client says is wrong.',
  access: ADMIN,
  query: DisputesQuery,
  answer: pageSchema(PaymentDetailSchema),
  message: 'The disputes',
});

export const getDispute = defineEndpoint({
  method: 'GET',
  path: '/:id',
  summary: 'See a dispute',
  description: 'The payment it is about. Its id is the one of the payment.',
  access: ADMIN,
  params: DisputeParams,
  answer: PaymentDetailSchema,
  message: 'The dispute',
  errors: ['payment_not_found'],
});

export const decideDispute = defineEndpoint({
  method: 'POST',
  path: '/:id/decision',
  summary: 'Decide a dispute',
  description: 'Splits the money on Stellar at once. It cannot be undone.',
  access: ADMIN,
  params: DisputeParams,
  body: DecisionBody,
  answer: PaymentDetailSchema,
  message: 'The dispute was decided',
  errors: [
    'payment_not_found',
    'wrong_state',
    'invalid_split',
    'terms_changed',
    'unexpected_transaction',
    'transaction_refused',
    'transaction_failed',
    'unconfirmed',
    'provider_error',
    'provider_busy',
    'not_configured',
  ],
});
