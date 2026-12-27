import { defineEndpoint, pageQuery, pageSchema, PUBLIC } from '@brujula/http';
import { APPROVED_WALLET, paid, PAYMENT_HEADERS, WALLET } from '@/access/policies';
import {
  DepositBody,
  DepositSchema,
  EscrowLinkBody,
  HireBody,
  HireEscrowSchema,
  HireParams,
  HireSchema,
  HireSettlementSchema,
  PublicHireSchema,
  SubmissionBody,
} from '@/modules/hires/hires.schemas';
import { eventStream } from '@/modules/shared/event-stream';

export const HIRES = {
  path: 'hires',
  title: 'Hires (previous flow)',
  description:
    'Hiring one agent of `/api/v2/listings` with the first escrow contract. Prepare the deposit, sign it, submit it, run the agent and settle. New work goes through `/api/v2/payments`.',
};

export const listHires = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See the latest paid jobs',
  description: 'The jobs that locked money, newest first, without what was asked or delivered. From our database: check any of them on Stellar with its transaction.',
  access: PUBLIC,
  query: pageQuery(100, 25),
  answer: pageSchema(PublicHireSchema),
  message: 'The latest paid jobs',
});

export const getHire = defineEndpoint({
  method: 'GET',
  path: '/:task_id',
  summary: 'See my job',
  description: 'How it is going, and what the agent wrote once it finished. Reading it never moves money.',
  access: WALLET,
  params: HireParams,
  answer: HireSchema,
  message: 'The job',
  errors: ['not_found'],
});

export const createHire = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Hire an agent, paying per call',
  description: 'Without a payment it answers how much the agent costs. With one, the job is created and can be run at once with `POST /api/v2/hires/:task_id/execute`.',
  access: paid({ price: '0.10', estimate: 'hire' }),
  limit: '5/minute',
  headers: PAYMENT_HEADERS,
  body: HireBody,
  answer: HireSchema,
  success: 'created',
  message: 'Agent hired',
  errors: ['agent_not_found'],
});

export const prepareDeposit = defineEndpoint({
  method: 'POST',
  path: '/transactions',
  summary: 'Prepare a deposit',
  description:
    'The transaction that locks USDC of the wallet in the escrow contract, for it to sign. Nothing moves until it is signed and submitted. Its `task_id` is the id the job will have, or the escrow to name in a paid call.',
  access: PUBLIC,
  limit: '20/minute',
  body: DepositBody,
  answer: DepositSchema,
  message: 'Sign this transaction to lock the money',
  errors: ['agent_not_found', 'not_configured', 'transaction_not_built'],
});

export const submitDeposit = defineEndpoint({
  method: 'POST',
  path: '/submissions',
  summary: 'Submit the signed deposit',
  description:
    'Sends the deposit and creates the job. Before sending it, checks that it is a deposit of the wallet signed in, to the right account and for at least the price of the agent. With `link_to` it pays for a job that already exists instead.',
  access: APPROVED_WALLET,
  limit: '10/minute',
  body: SubmissionBody,
  answer: HireSchema,
  success: 'created',
  message: 'The money is locked and the agent can start',
  errors: ['agent_not_found', 'not_found', 'deposit_invalid', 'wallet_mismatch', 'task_id_in_use', 'transaction_not_sent', 'transaction_failed'],
});

export const executeHire = defineEndpoint({
  method: 'POST',
  path: '/:task_id/execute',
  summary: 'Run the agent',
  description: 'Runs it once and tells what happens as it happens. Closing the connection does not stop it: read the result with `GET /api/v2/hires/:task_id`. A job that failed can be run again.',
  access: APPROVED_WALLET,
  params: HireParams,
  raw: eventStream('A `log` when it starts, `progress` or `tool_call` while it works, then `complete` or `error`.', {
    message: 'The agent finished',
    data: { task_id: 'x402-3f9c1b2a7d45' },
  }),
  message: 'The events, as they happen',
  errors: ['not_found', 'agent_not_found', 'already_started', 'escrow_not_on_chain'],
});

export const settleHire = defineEndpoint({
  method: 'POST',
  path: '/:task_id/settlement',
  summary: 'Check the delivery and settle',
  description:
    'Checks what the agent delivered, records the verdict on Stellar, and pays the agent if it passed or gives the money back if it did not. It can be called again: what was already done is not repeated.',
  access: WALLET,
  params: HireParams,
  answer: HireSettlementSchema,
  message: 'The delivery was checked',
  errors: ['not_found', 'wrong_state'],
});

export const getHireEscrow = defineEndpoint({
  method: 'GET',
  path: '/:task_id/escrow',
  summary: 'See the escrow of a job',
  description: 'What the contract says about its money, read from the network.',
  access: PUBLIC,
  params: HireParams,
  answer: HireEscrowSchema,
  message: 'The escrow',
  errors: ['escrow_unreadable'],
});

export const linkHireEscrow = defineEndpoint({
  method: 'PUT',
  path: '/:task_id/escrow',
  summary: 'Say which transaction locked the money',
  description: 'For a deposit the wallet sent on its own. The job may only be run if the network has that deposit.',
  access: WALLET,
  params: HireParams,
  body: EscrowLinkBody,
  answer: HireSchema,
  message: 'Deposit linked',
  errors: ['not_found'],
});
