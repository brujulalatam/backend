import { doc, link, text, unixTime } from '@brujula/http';
import { z } from 'zod';
import type { Hire, HireEscrow, HireSettlement, PreparedDeposit, PublicHire } from '@/modules/hires/hires.interfaces';
import { UnsignedTransactionSchema } from '@/modules/shared/contract-call';
import { address, amount, CheckSchema, contractId, handle, signedXdr, task, taskId, transactionHash, usdc, wallet } from '@/modules/shared/fields';

export const HireParams = z.object({ task_id: taskId });

export const settlementStatus = doc(
  z.enum(['pending', 'settled', 'refunded', 'expired']),
  '`pending`: the money is still locked. `settled`: the agent was paid. `refunded`: the client has it back. `expired`: the deadline passed, so it can be refunded.',
  'pending',
);

const jobStatus = doc(z.string(), '`pending`, `running`, `complete`, `failed` or `refunded`.', 'complete');

export const HireSchema = z
  .object({
    task_id: taskId,
    agent: doc(z.string(), 'The agent that does it.', 'research-agent'),
    task: doc(z.string(), 'What was asked.', 'Compare the fees of three Stellar wallets'),
    status: jobStatus,
    output: doc(z.string().nullable(), 'What the agent wrote, as markdown. Null until it finishes.', '## Fees of three wallets…'),
    escrow_tx: transactionHash('The transaction that locked the money, or null when there is none.').nullable(),
    deadline_unix: unixTime('When the client can have the money back.'),
    settlement_status: settlementStatus,
  })
  .meta({ id: 'Hire' }) satisfies z.ZodType<Hire>;

export const HireBody = z.strictObject({ agent: handle('The agent to hire, from `/api/v2/listings`.'), task: task() });

export const DepositBody = z.strictObject({
  wallet: wallet('Who pays, and signs the transaction.'),
  amount_usdc: amount('How much to lock.', '1.5'),
  agent: handle('The agent it is for. Leave it out for a paid call that has no agent of its own, such as a debate.').optional(),
  deadline_seconds: doc(z.number().int().min(60).max(604_800).default(300), 'How long until the money can go back to who paid.', 300),
});

export const DepositSchema = UnsignedTransactionSchema.extend({
  task_id: taskId,
  amount_usdc: usdc('What it locks.', '1.5'),
  deadline_unix: unixTime('When the money can go back.'),
  agent_identity: doc(
    z.object({
      agent: doc(z.string(), 'The agent.', 'research-agent'),
      agent_id_8004: doc(z.number().int().nullable(), 'Its number in the public registry of agents, if it has one.', 7),
      payment_address: address('Where it is paid.'),
      address_source: doc(z.enum(['8004', 'local']), 'Who says so: the public registry, or this server.', 'local'),
      registry: contractId('That registry.'),
    }),
    'So the client can check who gets paid.',
  ).nullable(),
}).meta({ id: 'PreparedDeposit' }) satisfies z.ZodType<PreparedDeposit>;

export const SubmissionBody = z
  .strictObject({
    signed_xdr: signedXdr,
    agent: handle('The agent to hire. Needed for a new job.').optional(),
    task: text('What to do. Needed for a new job.', 'Compare the fees of three Stellar wallets', 20_000).optional(),
    link_to: taskId.describe('A job that already exists, to pay for it with this deposit.').optional(),
  })
  .refine((body) => body.link_to || body.agent, { path: ['agent'], message: 'A new job needs an agent' })
  .refine((body) => body.link_to || body.task, { path: ['task'], message: 'A new job needs a task' });

export const PublicHireSchema = z
  .object({
    task_id: taskId,
    agent: doc(z.string(), 'The agent.', 'research-agent'),
    status: jobStatus,
    settlement_status: settlementStatus,
    deadline_unix: unixTime('When the client can have the money back.'),
    created_at: unixTime('When it was hired.'),
    escrow_tx: transactionHash('The transaction that locked the money.'),
    escrow_tx_url: link('That transaction in an explorer.'),
    refund_tx: transactionHash('The transaction that gave the money back, if it went back.').nullable(),
  })
  .meta({ id: 'PublicHire' }) satisfies z.ZodType<PublicHire>;

export const HireEscrowSchema = z
  .object({
    task_id: taskId,
    on_chain: doc(z.boolean(), 'Whether the network has it. An old one may have been archived.'),
    escrow_status: doc(z.string().nullable(), 'What the contract says: `Created`, `Released`, `Refunded` or `Settled`.', 'Created'),
    client: address('Who paid.').nullable(),
    agent: address('Who gets paid.').nullable(),
    amount_usdc: usdc('What it holds.', '1.5000000').nullable(),
    deadline_unix: unixTime('When the money can go back.').nullable(),
    settlement_status: settlementStatus.nullable(),
    contract_id: contractId('The contract that holds it. Null when it is not set up.').nullable(),
    contract_url: link('It, in an explorer.').nullable(),
  })
  .meta({ id: 'HireEscrow' }) satisfies z.ZodType<HireEscrow>;

export const EscrowLinkBody = z.strictObject({
  escrow_tx: doc(z.string().trim().regex(/^[0-9a-f]{64}$/), 'The transaction that locked the money.', '5c7e1f0b2a9d4c6e8f1032547698badc5c7e1f0b2a9d4c6e8f1032547698badc'),
});

export const SettlementSchema = z.object({
  tx: transactionHash('The transaction that paid.'),
  cost_usdc: usdc('What the work cost.', '0.0500000'),
});

export const RefundSchema = z.object({
  tx: transactionHash('The transaction that gave the money back, if it was sent.').nullable(),
  status: doc(z.string(), 'What the network said.', 'SUCCESS'),
});

export const HireSettlementSchema = HireSchema.extend({
  evidence: doc(
    z.object({
      hash: transactionHash('The hash of what was delivered.'),
      verdict: doc(z.enum(['passed', 'failed']), 'What the checks concluded.', 'passed'),
      checks: doc(z.array(CheckSchema), 'The checks, one by one.'),
      attestation: doc(
        z.object({
          status: doc(z.string(), 'What happened: `SUCCESS`, `ALREADY_ATTESTED`, `NOT_CONFIGURED` or `ERROR`.', 'SUCCESS'),
          tx: transactionHash('The transaction that recorded the verdict.').nullable(),
        }),
        'The verdict recorded on Stellar just now, or null when there was nothing to record.',
      ).nullable(),
      gate: doc(
        z.object({
          allowed: doc(z.boolean(), 'Whether Stellar justifies paying the agent.'),
          reason: doc(z.string(), 'Why.', 'attestation passed, evidence hash matches'),
        }),
        'The last word before the money moves.',
      ),
      contract: contractId('The contract that keeps the verdicts.').nullable(),
    }),
    'How the delivery was checked.',
  ),
  settlement: doc(SettlementSchema, 'The payment made just now, or null.').nullable(),
  refund: doc(RefundSchema, 'The refund made just now, or null.').nullable(),
}).meta({ id: 'HireSettlement' }) satisfies z.ZodType<HireSettlement>;
