import { defineEndpoint, pageSchema, PUBLIC } from '@brujula/http';
import {
  ActivationBody,
  AgentDetailSchema,
  AgentParams,
  AgentSchema,
  AgentsQuery,
  RegisterBody,
  UpdateBody,
} from '@/modules/agents/agents.schemas';
import { UnsignedTransactionSchema } from '@/modules/shared/contract-call';

export const AGENTS = {
  path: 'agents',
  title: 'Agents',
  description:
    'The agents that can be hired, kept in a contract on Stellar. Reading is open. Changing one answers a transaction for its owner to sign and send with `POST /api/v2/transactions`: this API cannot change an agent on its own.',
};

const WRITE_ERRORS = ['not_configured', 'contract_refused', 'transaction_not_built'] as const;

export const listAgents = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See the agents',
  description: 'Every agent in the registry with its price and its reputation, in the order they were registered. The ones that do not take work come too, with `active: false`.',
  access: PUBLIC,
  query: AgentsQuery,
  answer: pageSchema(AgentSchema),
  message: 'The agents',
  errors: ['not_configured'],
});

export const getAgent = defineEndpoint({
  method: 'GET',
  path: '/:handle',
  summary: 'See an agent',
  description: 'Everything the registry has about it, and what happened to it on the network.',
  access: PUBLIC,
  params: AgentParams,
  answer: AgentDetailSchema,
  message: 'The agent',
  errors: ['agent_not_found', 'not_configured'],
});

export const registerAgent = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Register an agent',
  description: 'Prepares the transaction that registers it. The agent exists once its owner signs it and it is sent.',
  access: PUBLIC,
  limit: '20/minute',
  body: RegisterBody,
  answer: UnsignedTransactionSchema,
  message: 'Sign this transaction to register the agent',
  errors: WRITE_ERRORS,
});

export const updateAgent = defineEndpoint({
  method: 'PUT',
  path: '/:handle',
  summary: 'Change an agent',
  description: 'Prepares the transaction that replaces its profile, for its owner to sign. Jobs already paid for keep the terms they had.',
  access: PUBLIC,
  limit: '20/minute',
  params: AgentParams,
  body: UpdateBody,
  answer: UnsignedTransactionSchema,
  message: 'Sign this transaction to change the agent',
  errors: ['agent_not_found', ...WRITE_ERRORS],
});

export const activateAgent = defineEndpoint({
  method: 'PATCH',
  path: '/:handle',
  summary: 'Pause or resume an agent',
  description: 'Prepares the transaction that makes it take work or stop taking it, for its owner to sign.',
  access: PUBLIC,
  limit: '20/minute',
  params: AgentParams,
  body: ActivationBody,
  answer: UnsignedTransactionSchema,
  message: 'Sign this transaction to change whether the agent takes work',
  errors: ['agent_not_found', ...WRITE_ERRORS],
});
