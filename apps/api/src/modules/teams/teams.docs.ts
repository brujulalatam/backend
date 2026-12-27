import { defineEndpoint } from '@brujula/http';
import { APPROVED_WALLET, paid, PAYMENT_HEADERS, WALLET } from '@/access/policies';
import { eventStream } from '@/modules/shared/event-stream';
import { TeamBody, TeamParams, TeamSchema, TeamSettlementSchema } from '@/modules/teams/teams.schemas';

export const TEAMS = {
  path: 'teams',
  title: 'Teams (previous flow)',
  description: 'Several agents of `/api/v2/listings` on one job: each does the part it is good at, and the last one works with what the others did.',
};

export const createTeam = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Hire a team',
  description: 'Picks the best agent for each capability and divides the job between them. Without a payment it answers how much the team costs.',
  access: paid({ price: '0.30', estimate: 'team' }),
  limit: '3/minute',
  headers: PAYMENT_HEADERS,
  body: TeamBody,
  answer: TeamSchema,
  success: 'created',
  message: 'The team is ready',
  errors: ['too_many_capabilities', 'team_too_large', 'no_agents_for_capabilities'],
});

export const getTeam = defineEndpoint({
  method: 'GET',
  path: '/:task_id',
  summary: 'See my team',
  description: 'Who is in it, how the job was divided, and what each one wrote once they finished. Reading it never moves money.',
  access: WALLET,
  params: TeamParams,
  answer: TeamSchema,
  message: 'The team',
  errors: ['not_found'],
});

export const executeTeam = defineEndpoint({
  method: 'POST',
  path: '/:task_id/execute',
  summary: 'Run the team',
  description: 'Runs every step in its turn and tells what happens as it happens. A step that fails does not stop the others. Closing the connection does not stop the work.',
  access: APPROVED_WALLET,
  params: TeamParams,
  raw: eventStream('A `log` for each round, a `tool_call` when a step starts, `progress` when it ends, then `complete` or `error`.', {
    message: 'The team finished',
    data: { task_id: '3f9c1b2a7d454e0f9a3f9c1b2a7d454e', delivered: 2, steps: 2 },
  }),
  message: 'The events, as they happen',
  errors: ['not_found', 'already_started', 'escrow_not_on_chain'],
});

export const settleTeam = defineEndpoint({
  method: 'POST',
  path: '/:task_id/settlement',
  summary: 'Pay the team',
  description: 'Pays each agent what its work cost, from the escrow of the job, and gives the rest back. It can be called again: what was already paid is not repeated.',
  access: WALLET,
  params: TeamParams,
  answer: TeamSettlementSchema,
  message: 'The team',
  errors: ['not_found', 'wrong_state'],
});
