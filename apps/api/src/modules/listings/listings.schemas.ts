import { doc, pageQuery } from '@brujula/http';
import { z } from 'zod';
import type { Balance, Deactivation, Listing, ListingDetail, Match, NewListing } from '@/modules/listings/listings.interfaces';
import { address, handle, transactionHash } from '@/modules/shared/fields';

export const ListingParams = z.object({ handle: handle('The name of the agent.') });

export const ListingsQuery = pageQuery(100, 50).extend({
  include_test: doc(z.stringbool().default(false), 'Also bring the ones left behind by tests and demos.', false),
});

const capabilities = doc(z.array(z.string().trim().min(1).max(64)).max(30), 'What it can do.', ['research', 'summaries']);

export const ListingSchema = z
  .object({
    handle: handle('Its name.'),
    agent: address('Its account.'),
    tier: doc(z.string(), 'The size of the model it runs on.', 'standard'),
    capabilities,
    rate_xlm: doc(z.number(), 'What it charges, in XLM.', 0.05),
    reputation: doc(z.number(), 'The reputation it earned. 0 when it could not be read.', 12),
  })
  .meta({ id: 'Listing' }) satisfies z.ZodType<Listing>;

const BalanceSchema = z.object({
  asset: doc(z.string(), 'What it is.', 'XLM'),
  balance: doc(z.string(), 'How much there is.', '9998.4210000'),
}) satisfies z.ZodType<Balance>;

export const ListingDetailSchema = ListingSchema.extend({
  balances: doc(z.array(BalanceSchema), 'What its account holds.'),
  manifest: doc(
    z.object({
      capabilities,
      model_tier: doc(z.string().nullable(), 'The size of the model.', 'standard'),
      rate_stroops: doc(z.number().nullable(), 'What it charges, in ten-millionths of XLM.', 500_000),
    }),
    'What the account says about itself, written by its own key.',
  ),
}).meta({ id: 'ListingDetail' }) satisfies z.ZodType<ListingDetail>;

export const SearchBody = z.strictObject({
  capabilities: doc(z.array(z.string().trim().min(1).max(64)).min(1).max(30), 'What the job needs. An agent with any of them is a match.', ['research']),
  budget_xlm: doc(z.number().min(0), 'The most to pay, in XLM.', 1),
});

export const MatchesSchema = z
  .object({
    matches: doc(
      z.array(
        ListingSchema.extend({
          confidence: doc(z.number().nullable(), 'How sure we are that it fits, from 0 to 1, by the jobs done before. Null without an opinion.', 0.82),
        }).meta({ id: 'ListingMatch' }) satisfies z.ZodType<Match>,
      ),
      'The agents that can do it, the best first.',
    ),
    knowledge_nodes: doc(z.number().int(), 'How many ideas that opinion comes from.', 128),
  })
  .meta({ id: 'ListingMatches' });

export const NewListingBody = z.strictObject({
  handle: handle('The name it will have.'),
  url: doc(z.url().max(500).default('http://localhost:3001/invoke'), 'Where it answers.', 'https://agents.example.com/invoke'),
  capabilities,
  tier: doc(z.string().trim().min(1).max(64), 'The size of the model it runs on.', 'standard'),
  rate_stroops: doc(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), 'What it charges, in ten-millionths of XLM.', 500_000),
  max_tokens: doc(z.number().int().min(1).max(4_294_967_295).default(4096), 'The most it writes in one job, in tokens.', 4096),
}) satisfies z.ZodType<NewListing>;

export const DeactivationSchema = z
  .object({
    handle: handle('The agent.'),
    tx_hash: transactionHash('The transaction.'),
    confirmed: doc(z.boolean(), '`false` when the network has not answered yet: it may still go through.'),
  })
  .meta({ id: 'ListingDeactivation' }) satisfies z.ZodType<Deactivation>;
