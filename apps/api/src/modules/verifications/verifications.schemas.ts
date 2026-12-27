import { doc, link, text, unixTime } from '@brujula/http';
import { z } from 'zod';
import { address, CheckSchema, contractId, sha256, taskId, transactionHash } from '@/modules/shared/fields';
import type { Attested, Deliverable, Verification } from '@/modules/verifications/verifications.interfaces';

const verdict = (description: string) => doc(z.enum(['passed', 'failed']), description, 'passed');

export const TaskParams = z.object({ task_id: taskId });

export const DeliverableBody = z.strictObject({
  task_id: taskId,
  brief: text('What was asked, exactly as it was sent.', 'Compare the fees of three Stellar wallets', 50_000),
  output: text('The deliverable you hold, exactly as you received it.', '## Fees of three wallets…', 1_000_000),
  agent: doc(z.string().max(64).default(''), 'The name of the agent.', 'research-agent'),
  called_tools: doc(z.array(z.string().max(200)).max(200).default([]), 'The tools the agent said it used, in order.', ['search_web']),
}) satisfies z.ZodType<Deliverable>;

export const AttestedSchema = z
  .object({
    task_id: taskId,
    attested: doc(z.boolean(), 'Whether Stellar has a verdict for this task. `false` only means nobody checked it yet.'),
    verdict: verdict('What the check concluded.').nullable(),
    evidence_hash: sha256('The hash of the evidence that was checked.').nullable(),
    agent: address('The account of the agent.').nullable(),
    attested_at: unixTime('When it was recorded.').nullable(),
    contract: contractId('The contract that keeps the verdicts.').nullable(),
    contract_url: link('That contract in an explorer.', 'https://stellar.expert/explorer/testnet/contract/CD5Z…').nullable(),
  })
  .meta({ id: 'Attestation' }) satisfies z.ZodType<Attested>;

export const VerificationSchema = AttestedSchema.extend({
  computed_hash: transactionHash('The hash of the deliverable you sent.'),
  matches: doc(z.boolean(), 'Whether it is the deliverable that was checked.'),
  recomputed_verdict: verdict('What the same checks say about the deliverable you sent.'),
  checks: doc(z.array(CheckSchema), 'Those checks, one by one.'),
  conclusion: doc(
    z.enum(['not_attested', 'other_deliverable', 'verified_passed', 'verified_failed']),
    '`verified_passed`: it is the one that was checked and it passed. `verified_failed`: it is, and it failed, so the client should have the money back. `other_deliverable`: the verdict is about other content. `not_attested`: nobody checked this task.',
    'verified_passed',
  ),
}).meta({ id: 'Verification' }) satisfies z.ZodType<Verification>;
