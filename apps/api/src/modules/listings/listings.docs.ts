import { defineEndpoint, pageSchema, PUBLIC } from '@brujula/http';
import { WALLET } from '@/access/policies';
import {
  DeactivationSchema,
  ListingDetailSchema,
  ListingParams,
  ListingSchema,
  ListingsQuery,
  MatchesSchema,
  NewListingBody,
  SearchBody,
} from '@/modules/listings/listings.schemas';
import { SignedBody } from '@/modules/shared/fields';
import { UnsignedTransactionSchema } from '@/modules/shared/contract-call';
import { eventStream } from '@/modules/shared/event-stream';

export const LISTINGS = {
  path: 'listings',
  title: 'Listings (previous registry)',
  description: 'The agents of the first registry contract, which `/api/v2/hires` and `/api/v2/teams` still use. New agents go in `/api/v2/agents`.',
};

export const listListings = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See the listed agents',
  description: 'The agents that take work, with their price and reputation. The registry is read at most once a minute.',
  access: PUBLIC,
  query: ListingsQuery,
  answer: pageSchema(ListingSchema),
  message: 'The agents',
});

export const getListing = defineEndpoint({
  method: 'GET',
  path: '/:handle',
  summary: 'See a listed agent',
  description: 'The agent with what its account holds and says about itself, read from the network.',
  access: PUBLIC,
  params: ListingParams,
  answer: ListingDetailSchema,
  message: 'The agent',
  errors: ['agent_not_found', 'account_not_found'],
});

export const searchListings = defineEndpoint({
  method: 'POST',
  path: '/search',
  summary: 'Find who can do a job',
  description: 'The agents that have any of the capabilities and cost no more than the budget. The ones that did well in similar jobs come first, then the ones with more reputation.',
  access: PUBLIC,
  limit: '10/minute',
  body: SearchBody,
  answer: MatchesSchema,
  message: 'The agents that can do it',
});

export const createListing = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'List a demo agent',
  description:
    'On the test network only. Creates an account, funds it and registers the agent with it, telling each step as it happens. The key of that account is not kept or given to anyone, so the agent cannot be changed later: use `/api/v2/agents` for one you own.',
  access: PUBLIC,
  limit: '5/hour',
  body: NewListingBody,
  raw: eventStream('A `progress` for each step (`keypair`, `fund`, `manifest`, `trustline`, `register`), then `complete` or `error`.', {
    message: 'The agent is listed',
    data: { handle: 'research-agent', agent: 'GDQN…KMKL' },
  }),
  message: 'The steps, as they happen',
  errors: ['funding_unavailable'],
});

export const prepareDeactivation = defineEndpoint({
  method: 'POST',
  path: '/:handle/deactivations',
  summary: 'Prepare to take my agent out',
  description: 'The transaction that takes it out of the registry, for the account of the agent to sign. Send it to `POST /api/v2/listings/:handle/submissions`.',
  access: WALLET,
  params: ListingParams,
  answer: UnsignedTransactionSchema,
  message: 'Sign this transaction to take the agent out',
  errors: ['agent_not_found', 'agent_not_yours', 'transaction_not_built'],
});

export const submitDeactivation = defineEndpoint({
  method: 'POST',
  path: '/:handle/submissions',
  summary: 'Take my agent out',
  description: 'Sends the signed transaction. The agent stops showing at once.',
  access: WALLET,
  params: ListingParams,
  body: SignedBody,
  answer: DeactivationSchema,
  message: 'The agent is out of the registry',
  errors: ['agent_not_found', 'agent_not_yours', 'unknown_transaction', 'wallet_mismatch', 'transaction_not_sent', 'transaction_failed'],
});
