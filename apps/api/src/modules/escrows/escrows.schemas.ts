import { doc, link, pageQuery, text, unixTime } from '@brujula/http';
import { z } from 'zod';
import {
  ESCROW_ACTIONS,
  type Escrow,
  type EscrowDetail,
  type EscrowsConfig,
  type ListedEscrow,
  type PreparedEscrow,
} from '@/modules/escrows/escrows.interfaces';
import { ChainEventSchema, UnsignedTransactionSchema } from '@/modules/shared/contract-call';
import { EvidenceDocumentSchema } from '@/modules/shared/evidence';
import { address, amount, amountOrZero, contractId, handle, sha256, task, taskId, transactionHash, usdc } from '@/modules/shared/fields';

export const EscrowParams = z.object({ task_id: taskId });
export const DeliveryParams = z.object({ task_id: taskId, agent: handle('The agent that delivered.') });

const status = doc(
  z.enum(['Funded', 'Submitted', 'Disputed', 'Released', 'Refunded', 'Resolved']),
  '`Funded`: the agents work. `Submitted`: the client reviews. `Disputed`: the client rejected it. `Released`: the agents were paid. `Refunded`: the client has it back. `Resolved`: it was split.',
  'Funded',
);

export const EscrowsQuery = pageQuery(100, 25).extend({
  client: address('Only the escrows of this client.').optional(),
  status: status.describe('Only the escrows in this status.').optional(),
});

const code = doc(z.string(), 'The SHA-256 of the code of the contract, so anyone can check it is the published one.', 'a1f0…');

export const EscrowsConfigSchema = z
  .object({
    network: doc(z.string(), 'The Stellar network.', 'testnet'),
    network_passphrase: doc(z.string(), 'Its passphrase, which every signature covers.', 'Test SDF Network ; September 2015'),
    rpc_url: link('A public node to read the contracts from. Null when this server has none to offer.', 'https://soroban-testnet.stellar.org').nullable(),
    escrow_contract: contractId('The contract that holds the money. Null when it is not set up.').nullable(),
    escrow_contract_url: link('It, in an explorer.').nullable(),
    registry_contract: contractId('The contract with the agents. Null when it is not set up.').nullable(),
    registry_contract_url: link('It, in an explorer.').nullable(),
    usdc_contract: contractId('The USDC it takes. Null when it is not set up.').nullable(),
    wasm_hashes: doc(z.object({ escrow: code, registry: code }), 'The code each contract runs.'),
  })
  .meta({ id: 'EscrowsConfig' }) satisfies z.ZodType<EscrowsConfig>;

export const EscrowSchema = z
  .object({
    task_id: taskId,
    client: address('Who paid.'),
    arbiter: address('Who decides if the client rejects the work and they do not agree.'),
    amount_usdc: usdc('What it holds, or held.', '1.5'),
    status,
    deadline_unix: unixTime('When the agents must have delivered.'),
    review_window_seconds: doc(z.number().int(), 'How long the client has to answer after the last delivery.', 86_400),
    funded_at: unixTime('When the money was locked.'),
    submitted_at: unixTime('When the last agent delivered.').nullable(),
    disputed_at: unixTime('When the client rejected it.').nullable(),
    closed_at: unixTime('When the money left.').nullable(),
    shares: doc(
      z.array(
        z.object({
          agent: doc(z.string(), 'The agent.', 'research-agent'),
          amount_usdc: usdc('Its part.', '1.5'),
          evidence_hash: transactionHash('The hash of its evidence, once it delivered.').nullable(),
        }),
      ),
      'The part of each agent.',
    ),
  })
  .meta({ id: 'Escrow' }) satisfies z.ZodType<Escrow>;

export const ListedEscrowSchema = EscrowSchema.extend({
  funded_tx: transactionHash('The transaction that locked the money.'),
  funded_tx_url: link('It, in an explorer.'),
}).meta({ id: 'ListedEscrow' }) satisfies z.ZodType<ListedEscrow>;

export const EscrowDetailSchema = z
  .object({
    task_id: taskId,
    escrow: doc(EscrowSchema, 'The escrow, or null until the wallet sends the transaction that creates it.').nullable(),
    read_from: doc(z.enum(['contract', 'events']), 'Where it was read: the contract itself, or its events when the network already archived it.', 'contract').nullable(),
    job: doc(
      z.object({
        status: doc(z.enum(['awaiting_funding', 'running', 'delivered', 'failed']), 'How the work goes.', 'delivered'),
        created_at: unixTime('When it was asked for.'),
      }),
      'The work, when it was asked for here.',
    ).nullable(),
    deliveries: doc(
      z.array(
        z.object({
          agent: doc(z.string(), 'The agent.', 'research-agent'),
          evidence_hash: transactionHash('The hash of its evidence.'),
          submit_tx: transactionHash('The transaction that wrote it on Stellar, or null when it was not sent.').nullable(),
          submit_tx_url: link('It, in an explorer.').nullable(),
        }),
      ),
      'What the agents delivered.',
    ),
    events: doc(z.array(ChainEventSchema), 'What the contract said about it, oldest first.'),
    contract_url: link('The contract in an explorer.'),
  })
  .meta({ id: 'EscrowDetail' }) satisfies z.ZodType<EscrowDetail>;

export const NewEscrowBody = z.strictObject({
  task: task(),
  shares: doc(
    z.array(z.strictObject({ agent: handle(), amount_usdc: amount('Its part, up to its price.') })).min(1).max(20),
    'Who does it, and how much each one gets.',
  ),
  arbiter: address('Who decides if you reject the work. It has to be one of the arbiters every agent accepts.'),
  deadline_seconds: doc(z.number().int().min(60).max(31_536_000).default(3_600), 'How long the agents have.', 3_600),
  review_window_seconds: doc(z.number().int().min(60).max(31_536_000).default(86_400), 'How long you have to answer after the last delivery.', 86_400),
});

export const PreparedEscrowSchema = UnsignedTransactionSchema.extend({
  task_id: taskId,
  amount_usdc: usdc('What it will lock.', '1.5'),
  deadline_unix: unixTime('When the agents must have delivered.'),
  review_window_seconds: doc(z.number().int(), 'How long the client has to answer.', 86_400),
}).meta({ id: 'PreparedEscrow' }) satisfies z.ZodType<PreparedEscrow>;

export const StepBody = z
  .strictObject({
    action: doc(
      z.enum(ESCROW_ACTIONS),
      [
        'The client: `approve` (one agent) or `settle_team` (several) pays them, `reject` opens a dispute, `settle_mutual` splits it with the agreement of the agents.',
        'The arbiter: `arbitrate` splits it.',
        'Anyone: `refund_expired` after the deadline, `release_after_review` when the client did not answer, `split_after_arbitration_timeout` when the arbiter did not, `claim` pays what a transfer could not, `extend_ttl` keeps it readable.',
      ].join(' '),
      'approve',
    ),
    source: address('Who will sign it and pay the fee.'),
    client_amount_usdc: amountOrZero('For `settle_mutual` and `arbitrate`: how much goes back to the client.').optional(),
    reason_hash: sha256('For `reject`: the SHA-256 of the reason, which is what the contract keeps.').optional(),
    recipient: address('For `claim`: who is owed.').optional(),
  })
  .refine(({ action, client_amount_usdc }) => client_amount_usdc !== undefined || (action !== 'settle_mutual' && action !== 'arbitrate'), {
    path: ['client_amount_usdc'],
    message: 'This action needs it',
  })
  .refine(({ action, reason_hash }) => action !== 'reject' || reason_hash !== undefined, { path: ['reason_hash'], message: 'This action needs it' })
  .refine(({ action, recipient }) => action !== 'claim' || recipient !== undefined, { path: ['recipient'], message: 'This action needs it' });

export const VerificationBody = z.strictObject({
  document: EvidenceDocumentSchema,
  zip_base64: text('The ZIP the agent delivered, in base64, to check its files too.', 'UEsDBAoAAAAAAAAAIQ…', 24_000_000).optional(),
});
