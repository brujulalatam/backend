import { defineEndpoint, pageSchema, PUBLIC } from '@brujula/http';
import { APPROVED_WALLET, WALLET } from '@/access/policies';
import {
  BuiltTransactionSchema,
  NewPaymentBody,
  PaymentDetailSchema,
  PaymentParams,
  PaymentSchema,
  PaymentsConfigSchema,
  PaymentsQuery,
  StepBody,
} from '@/modules/payments/payments.schemas';
import { eventStream } from '@/modules/shared/event-stream';
import { EvidenceSchema, ZIP } from '@/modules/shared/evidence';
import { SignedBody } from '@/modules/shared/fields';

export const PAYMENTS = {
  path: 'payments',
  title: 'Payments',
  description:
    'Paying an agent with money held by a contract of Trustless Work until it delivers. Create the payment, then prepare, sign and submit each step: `deploy`, `fund`, run the agent, `approve` and `release`. If the agent fails or runs out of time, the money goes back on its own.',
};

export const getPaymentsConfig = defineEndpoint({
  method: 'GET',
  path: '/config',
  summary: 'See the terms',
  description: 'The network, the accounts, the fee and the times every payment has, to check a transaction before signing it.',
  access: PUBLIC,
  answer: PaymentsConfigSchema,
  message: 'The terms',
});

export const listPayments = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See my payments',
  description: 'The payments of the wallet, newest first, as we last saw them.',
  access: WALLET,
  query: PaymentsQuery,
  answer: pageSchema(PaymentSchema),
  message: 'Your payments',
});

export const createPayment = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Start a payment',
  description: 'Fixes the agent, the job and the price. No money moves: the next step is `deploy`.',
  access: APPROVED_WALLET,
  limit: '10/minute',
  body: NewPaymentBody,
  answer: PaymentDetailSchema,
  success: 'created',
  message: 'Payment created',
  errors: ['agent_unavailable', 'agent_cannot_receive', 'insufficient_usdc', 'wallet_has_role', 'not_configured'],
});

export const getPayment = defineEndpoint({
  method: 'GET',
  path: '/:id',
  summary: 'See a payment',
  description: 'How it is on Stellar now, what the agent delivered and every transaction it had.',
  access: WALLET,
  params: PaymentParams,
  answer: PaymentDetailSchema,
  message: 'The payment',
  errors: ['payment_not_found'],
});

export const preparePaymentStep = defineEndpoint({
  method: 'POST',
  path: '/:id/transactions',
  summary: 'Prepare the next step',
  description: 'The transaction of a step, for the wallet to sign. What the provider prepares is checked here, so it does only what the step says.',
  access: WALLET,
  limit: '20/minute',
  params: PaymentParams,
  body: StepBody,
  answer: BuiltTransactionSchema,
  message: 'Sign this transaction',
  errors: [
    'payment_not_found',
    'wrong_state',
    'terms_changed',
    'unexpected_transaction',
    'provider_error',
    'provider_busy',
    'not_configured',
  ],
});

export const submitPaymentStep = defineEndpoint({
  method: 'POST',
  path: '/:id/submissions',
  summary: 'Submit a signed step',
  description: 'Sends the transaction that was prepared here, once signed, and waits for Stellar.',
  access: WALLET,
  limit: '20/minute',
  params: PaymentParams,
  body: SignedBody,
  answer: PaymentDetailSchema,
  message: 'The step is on Stellar',
  errors: ['payment_not_found', 'wrong_state', 'unknown_transaction', 'not_signed', 'busy', 'transaction_refused', 'transaction_failed', 'unconfirmed', 'terms_changed', 'not_configured'],
});

export const executePayment = defineEndpoint({
  method: 'POST',
  path: '/:id/execute',
  summary: 'Run the agent',
  description:
    'Runs the agent of a funded payment and writes the hash of its evidence on Stellar. It runs once. If it fails, the money goes back. Closing the connection does not stop it.',
  access: APPROVED_WALLET,
  limit: '10/minute',
  params: PaymentParams,
  raw: eventStream('A `log` for each stage (`data.stage`: `working`, `recording` or `returning`), then `complete` with the payment.', {
    message: 'delivered',
    data: { id: 'pay-3f9c1b2a7d454e0f9a3f', status: 'delivered' },
  }),
  message: 'The events, as they happen',
  errors: ['payment_not_found', 'wrong_state', 'deadline_passed', 'already_started', 'terms_changed', 'not_configured'],
});

export const getPaymentEvidence = defineEndpoint({
  method: 'GET',
  path: '/:id/evidence',
  summary: 'See the evidence of a delivery',
  description: 'What the agent says it delivered, checked against the hash it wrote on the contract. Anyone who has the id can read it.',
  access: PUBLIC,
  params: PaymentParams,
  answer: EvidenceSchema,
  message: 'The evidence',
  errors: ['delivery_not_found', 'escrow_unreadable'],
});

export const downloadPaymentDelivery = defineEndpoint({
  method: 'GET',
  path: '/:id/package',
  summary: 'Download a delivery',
  description: 'The ZIP with what the agent delivered.',
  access: WALLET,
  params: PaymentParams,
  raw: ZIP,
  message: 'The delivery',
  errors: ['payment_not_found', 'delivery_not_found'],
});
