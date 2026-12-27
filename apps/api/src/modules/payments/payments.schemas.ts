import { doc, link, pageQuery, text, unixTime } from '@brujula/http';
import { z } from 'zod';
import { type BuiltTransaction, CLIENT_STEPS, type ClientStep, MAX_REASON_CHARS } from '@/marketplace/trustless-work/payment-flow';
import type { PaymentDetail, PaymentsConfig, PaymentSummary } from '@/modules/payments/payments.interfaces';
import { address, CONTRACT_EXAMPLE, contractId, handle, HASH_EXAMPLE, task, transactionHash, usdc } from '@/modules/shared/fields';

const paymentId = doc(z.string().trim().regex(/^[A-Za-z0-9-]{1,64}$/), 'The id of the payment.', 'pay-3f9c1b2a7d454e0f9a3f');

export const PaymentParams = z.object({ id: paymentId });

const status = doc(
  z.enum(['draft', 'deployed', 'funded', 'delivered', 'approved', 'released', 'disputed', 'resolved']),
  '`draft`: the contract is not created. `deployed`: it waits for the money. `funded`: the agent works. `delivered`: the client reviews. `approved`: it can be paid. `released`: the agent was paid. `disputed`: a split is being decided. `resolved`: it was split or returned.',
  'delivered',
);

export const PaymentsQuery = pageQuery(100, 25).extend({ status: status.describe('Only the payments in this status.').optional() });

const step = doc(
  z.enum(Object.keys(CLIENT_STEPS) as [ClientStep, ...ClientStep[]]),
  '`deploy` creates the contract, `fund` locks the money, `approve` accepts the delivery, `release` pays, `dispute` asks for a person to look at it.',
  'fund',
);

export const NewPaymentBody = z.strictObject({ agent: handle('Who does it: one of `agents` in `GET /api/v2/payments/config`.'), task: task() });

export const StepBody = z.strictObject({
  step,
  reason: doc(z.string().trim().max(MAX_REASON_CHARS), 'For `dispute`: what is wrong with the delivery, in 10 characters or more.', 'The report only covers two of the three wallets').optional(),
});

export const PaymentsConfigSchema = z
  .object({
    enabled: doc(z.boolean(), 'Whether payments can be made now.'),
    provider: doc(z.string(), 'Whose contracts hold the money.', 'Trustless Work'),
    network: doc(z.string(), 'The Stellar network.', 'testnet'),
    network_passphrase: doc(z.string(), 'Its passphrase, which every signature covers.', 'Test SDF Network ; September 2015'),
    rpc_url: link('A public node to read the contracts from. Null when this server has none to offer.', 'https://soroban-testnet.stellar.org').nullable(),
    usdc_issuer: address('Who issues the USDC.'),
    usdc_contract: contractId('The contract of that USDC.'),
    platform: address('Our account in every payment. It takes nothing.').nullable(),
    resolver: address('The account that splits a disputed payment. It can do nothing else.').nullable(),
    wasm_hashes: doc(z.array(z.string()), 'The code a payment contract may run.', [HASH_EXAMPLE]),
    fee_bps: doc(z.number().int(), 'What the provider keeps, in hundredths of a percent.', 30),
    delivery_seconds: doc(z.number().int(), 'How long an agent has.', 3_600),
    review_seconds: doc(z.number().int(), 'How long the client has to answer.', 259_200),
    release_after_review: doc(z.boolean(), 'Whether the agent is paid when the client does not answer in that time.'),
    agents: doc(z.array(z.string()), 'Who can be paid here.', ['research-agent']),
  })
  .meta({ id: 'PaymentsConfig' }) satisfies z.ZodType<PaymentsConfig>;

export const PaymentSchema = z
  .object({
    id: paymentId,
    agent: doc(z.string(), 'Who does it.', 'research-agent'),
    client: address('Who pays.'),
    task: doc(z.string(), 'What was asked.', 'Compare the fees of three Stellar wallets'),
    amount_usdc: usdc('What the contract holds, or held.', '1.5'),
    status,
    work: doc(z.enum(['waiting', 'running', 'delivered', 'failed']), 'How the agent goes.', 'delivered'),
    outcome: doc(z.enum(['paid', 'refunded', 'split']), 'How it ended for the client, once it is closed.', 'paid').nullable(),
    contract_id: contractId('Its own contract, once it exists.').nullable(),
    contract_url: link('It, in an explorer.').nullable(),
    created_at: unixTime('When it was started.'),
    funded_at: unixTime('When the money was locked.').nullable(),
    deadline: unixTime('When the agent must have delivered. After it the money goes back on its own.').nullable(),
    delivered_at: unixTime('When it delivered.').nullable(),
    review_ends_at: unixTime('When the agent is paid without an answer of the client. Null while that is off.').nullable(),
    closed_at: unixTime('When the money left.').nullable(),
    dispute: doc(
      z.object({
        kind: doc(
          z.enum(['quality', 'agent_failed', 'deadline', 'review_elapsed']),
          '`quality`: the client rejected the delivery and a person decides. The others are ours and settle on their own.',
          'quality',
        ),
        reason: doc(z.string(), 'What the client said.', 'The report only covers two of the three wallets'),
        note: doc(z.string(), 'What the person who decided it said.', 'Two thirds of the work was delivered'),
        opened_at: unixTime('When it was opened.'),
      }),
      'The dispute, if there was one.',
    ).nullable(),
    client_amount_usdc: usdc('What went back to the client, before the fee of the provider, once it was split.', '0.5').nullable(),
    roles: doc(
      z.object({
        service_provider: address('Who writes the delivery.'),
        receiver: address('Who gets paid.'),
        resolver: address('Who splits it if there is a dispute.'),
        platform: address('Us. It takes nothing.'),
      }),
      'The accounts in the contract, to check them before signing.',
    ),
  })
  .meta({ id: 'Payment' }) satisfies z.ZodType<PaymentSummary>;

export const PaymentDetailSchema = PaymentSchema.extend({
  output: doc(z.string().nullable(), 'What the agent wrote, once its delivery is on Stellar.', '## Fees of three wallets…'),
  evidence_hash: transactionHash('The hash of its evidence.').nullable(),
  transactions: doc(
    z.array(
      z.object({
        step: doc(z.enum(['deploy', 'fund', 'deliver', 'approve', 'release', 'dispute', 'resolve']), 'What it did.', 'fund'),
        hash: transactionHash('Its hash.'),
        at: unixTime('When.'),
        url: link('It, in an explorer.'),
      }),
    ),
    'Everything that was written on Stellar, newest first.',
  ),
  stale: doc(z.boolean(), 'True when Stellar could not be read just now, and this is the last thing we knew.', false),
}).meta({ id: 'PaymentDetail' }) satisfies z.ZodType<PaymentDetail>;

export const BuiltTransactionSchema = z
  .object({
    step,
    unsigned_xdr: doc(z.string(), 'The transaction to sign: base64 of its envelope.', 'AAAAAgAAAADg3G3hclysZlFitS+s5zWyiiJD5B0STWy5LXCj6i5yxQ…'),
    hash: transactionHash('The hash it will have.'),
    source: address('Who has to sign it.'),
    contract_id: doc(z.string().nullable(), 'The contract it calls. Null for `deploy`, which creates it.', CONTRACT_EXAMPLE),
    network_passphrase: doc(z.string(), 'The network it is for.', 'Test SDF Network ; September 2015'),
  })
  .meta({ id: 'PaymentStepTransaction' }) satisfies z.ZodType<BuiltTransaction>;

export const DecisionNote = text('Why. The client and the agent read it.', 'Two thirds of the work was delivered', MAX_REASON_CHARS);
