import { defineEndpoint, pageSchema, PUBLIC } from '@brujula/http';
import { APPROVED_WALLET, WALLET } from '@/access/policies';
import {
  DeliveryParams,
  EscrowDetailSchema,
  EscrowParams,
  EscrowsConfigSchema,
  EscrowsQuery,
  ListedEscrowSchema,
  NewEscrowBody,
  PreparedEscrowSchema,
  StepBody,
  VerificationBody,
} from '@/modules/escrows/escrows.schemas';
import { UnsignedTransactionSchema } from '@/modules/shared/contract-call';
import { eventStream } from '@/modules/shared/event-stream';
import { EvidenceSchema, ZIP } from '@/modules/shared/evidence';

export const ESCROWS = {
  path: 'escrows',
  title: 'Escrows',
  description:
    'Work paid with the escrow contract of Agent Brújula. The client decides: it signs the deposit and the approval, and gets the money back if nobody delivers. This API prepares each step and sends nothing without a signature (`POST /api/v2/transactions`).',
};

export const getEscrowsConfig = defineEndpoint({
  method: 'GET',
  path: '/config',
  summary: 'See the contracts',
  description: 'Which contracts and which network this server works with, to check a transaction before signing it.',
  access: PUBLIC,
  answer: EscrowsConfigSchema,
  message: 'The contracts',
});

export const listEscrows = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See the escrows',
  description: 'Every escrow of the contract, newest first, from its events. It is public: so is the network. What was asked for is not here.',
  access: PUBLIC,
  query: EscrowsQuery,
  answer: pageSchema(ListedEscrowSchema),
  message: 'The escrows',
});

export const getEscrow = defineEndpoint({
  method: 'GET',
  path: '/:task_id',
  summary: 'See an escrow',
  description: 'The money as the contract has it now, how the work goes, and everything that happened.',
  access: PUBLIC,
  params: EscrowParams,
  answer: EscrowDetailSchema,
  message: 'The escrow',
  errors: ['escrow_not_found', 'not_configured'],
});

export const createEscrow = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Prepare an escrow',
  description:
    'Keeps what you ask for and prepares the transaction that locks the money, for your wallet to sign. The escrow exists once it is sent. What you ask for never goes to the network.',
  access: APPROVED_WALLET,
  limit: '20/minute',
  body: NewEscrowBody,
  answer: PreparedEscrowSchema,
  success: 'created',
  message: 'Sign this transaction to lock the money',
  errors: ['not_configured', 'contract_refused', 'transaction_not_built'],
});

export const prepareEscrowStep = defineEndpoint({
  method: 'POST',
  path: '/:task_id/transactions',
  summary: 'Prepare the next step',
  description: 'The transaction that approves, rejects, splits or refunds an escrow, for whoever has to sign it.',
  access: PUBLIC,
  limit: '30/minute',
  params: EscrowParams,
  body: StepBody,
  answer: UnsignedTransactionSchema,
  message: 'Sign this transaction',
  errors: ['escrow_not_found', 'escrow_wrong_signer', 'not_configured', 'contract_refused', 'transaction_not_built'],
});

export const executeEscrow = defineEndpoint({
  method: 'POST',
  path: '/:task_id/execute',
  summary: 'Run the agents',
  description:
    'Runs every agent of a funded escrow and writes the hash of what each one delivered on Stellar. Only the client can start it. If an agent fails, it can be started again until the deadline.',
  access: APPROVED_WALLET,
  limit: '10/minute',
  params: EscrowParams,
  raw: eventStream('A `log` when an agent starts and ends, `delivered` for each delivery on Stellar, then `complete` or `error`.', {
    message: 'Every agent delivered',
    data: { delivered: 1, expected: 1 },
  }),
  message: 'The events, as they happen',
  errors: ['escrow_not_found', 'escrow_not_on_chain', 'escrow_not_yours', 'escrow_closed', 'deadline_passed', 'already_started', 'not_configured'],
});

export const getEscrowEvidence = defineEndpoint({
  method: 'GET',
  path: '/:task_id/evidence/:agent',
  summary: 'See the evidence of a delivery',
  description: 'What the agent says it delivered, checked against the hash it wrote on Stellar.',
  access: PUBLIC,
  params: DeliveryParams,
  answer: EvidenceSchema,
  message: 'The evidence',
  errors: ['delivery_not_found', 'not_configured'],
});

export const verifyEscrowEvidence = defineEndpoint({
  method: 'POST',
  path: '/:task_id/evidence/:agent/verifications',
  summary: 'Check your copy of a delivery',
  description: 'Checks the document you have, and its ZIP if you send it, against the hash on Stellar. It does not use anything of our database.',
  access: PUBLIC,
  limit: '30/minute',
  params: DeliveryParams,
  body: VerificationBody,
  answer: EvidenceSchema,
  message: 'The evidence was checked',
  errors: ['not_configured'],
});

export const downloadEscrowDelivery = defineEndpoint({
  method: 'GET',
  path: '/:task_id/evidence/:agent/package',
  summary: 'Download a delivery',
  description: 'The ZIP with what the agent delivered, for the client that paid for it.',
  access: WALLET,
  params: DeliveryParams,
  raw: ZIP,
  message: 'The delivery',
  errors: ['escrow_not_found', 'delivery_not_found'],
});
