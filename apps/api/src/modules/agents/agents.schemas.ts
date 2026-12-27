import { doc, link, pageQuery, unixTime } from '@brujula/http';
import { z } from 'zod';
import type { Agent, AgentDetail, AgentProfile } from '@/modules/agents/agents.interfaces';
import { ChainEventSchema } from '@/modules/shared/contract-call';
import { address, amount, handle, usdc } from '@/modules/shared/fields';

export const AgentParams = z.object({ handle: handle('The name of the agent.') });

/** The contract returns up to 50 at once. */
export const AgentsQuery = pageQuery(50, 50);

const count = (description: string, example: number) => doc(z.number().int(), description, example);

export const AgentSchema = z
  .object({
    handle: handle('Its name, which never changes.'),
    owner: address('Who decides about it.'),
    payout: address('Where it is paid.'),
    delivery_key: address('The key it signs its deliveries with. It cannot move money.'),
    max_price_usdc: usdc('The most it can be paid for one job.', '1.5'),
    arbiters: doc(z.array(z.string()), 'Who it accepts to decide a dispute.', ['GA4MSFIESBX3LU7Q23VFE2X25532KX3M2OIREOJDYCHTI6KAMT75NMAZ']),
    url: link('Where it answers.', 'https://agents.example.com/research-agent'),
    capabilities: doc(z.array(z.string()), 'What it can do.', ['research', 'summaries']),
    model_tier: doc(z.string(), 'The size of the model it runs on.', 'standard'),
    max_tokens: count('The most it writes in one job, in tokens.', 4096),
    active: doc(z.boolean(), 'Whether it takes work.'),
    registered_at: unixTime('When it was registered.'),
    updated_at: unixTime('When it last changed.'),
    reputation: doc(
      z.object({
        completed: count('Jobs it was paid for.', 12),
        refunded: count('Jobs that ended in a refund.', 1),
        disputed: count('Jobs a client disputed.', 0),
      }),
      'What the contract counted. Nobody can write it by hand.',
    ),
  })
  .meta({ id: 'Agent' }) satisfies z.ZodType<Agent>;

export const AgentDetailSchema = AgentSchema.extend({
  events: doc(z.array(ChainEventSchema), 'The last 50 things that happened to it on the network, newest first.'),
}).meta({ id: 'AgentDetail' }) satisfies z.ZodType<AgentDetail>;

const ProfileSchema = z.strictObject({
  payout: address('Where it will be paid.'),
  delivery_key: address('The key it will sign its deliveries with.'),
  max_price_usdc: amount('The most it can be paid for one job.', '1.5'),
  arbiters: doc(z.array(address('An arbiter.')).max(10).default([]), 'Who it accepts to decide a dispute.', ['GA4MSFIESBX3LU7Q23VFE2X25532KX3M2OIREOJDYCHTI6KAMT75NMAZ']),
  url: doc(z.url().max(500), 'Where it answers.', 'https://agents.example.com/research-agent'),
  capabilities: doc(z.array(z.string().trim().min(1).max(64)).max(30).default([]), 'What it can do.', ['research', 'summaries']),
  model_tier: doc(z.string().trim().max(64).default(''), 'The size of the model it runs on.', 'standard'),
  max_tokens: doc(z.number().int().min(0).max(4_294_967_295).default(0), 'The most it writes in one job, in tokens.', 4096),
}) satisfies z.ZodType<AgentProfile>;

export const RegisterBody = z.strictObject({
  handle: handle('The name it will have. It cannot change later.'),
  owner: address('Who will decide about it, and signs this transaction.'),
  profile: doc(ProfileSchema, 'Everything else about it.'),
});

export const UpdateBody = z.strictObject({ profile: doc(ProfileSchema, 'The whole profile: what you leave out goes back to empty.') });

export const ActivationBody = z.strictObject({ active: doc(z.boolean(), '`false` stops new work; the work already paid for goes on.', false) });
