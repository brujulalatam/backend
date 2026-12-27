import { defineEndpoint } from '@brujula/http';
import { BOT } from '@/access/policies';
import {
  BotStatusSchema,
  ClaimedSchema,
  InstallationsSchema,
  PersonIdParams,
  ReleaseBody,
  ReleasedSchema,
  RevisionSchema,
  RoutingBody,
  RoutingQuery,
  RoutingSchema,
  SavedPullSchema,
  SeenSchema,
  SpendBody,
  SpendSchema,
  ThrottleBody,
  UserTokenSchema,
  WorkerBody,
} from '@/modules/bot/bot-state.schemas';
import { PullStatusSchema } from '@/modules/shared/schemas';

export const BOT_STATE = {
  path: 'bot',
  title: 'Bot: state',
  description: 'What the workers share: who they may work for, what they learned, what they spent and how they are.',
};

/** The bot asks for these all the time, so they are left out of the record of operations. */
const OFTEN = { access: BOT, record: false } as const;

export const listInstallations = defineEndpoint({
  ...OFTEN,
  method: 'GET',
  path: '/installations',
  summary: 'Which installations to work for',
  description: 'The installations of approved people. The bot does nothing in any other one.',
  answer: InstallationsSchema,
  message: 'The installations',
});

export const createUserToken = defineEndpoint({
  method: 'POST',
  path: '/people/:id/tokens',
  summary: "Get a person's GitHub token",
  description:
    'To open the pull request a person just asked for as them. Without one, `user_token_not_found`: the bot opens it as itself. Asking may spend a one-time renewal, so do not repeat the call.',
  access: BOT,
  params: PersonIdParams,
  answer: UserTokenSchema,
  success: 'created',
  message: 'The token',
  errors: ['user_token_not_found'],
});

export const readRouting = defineEndpoint({
  ...OFTEN,
  method: 'GET',
  path: '/routing',
  summary: 'Read what was learned',
  description: 'The memory that decides how much effort each review gets, in one scope.',
  query: RoutingQuery,
  answer: RoutingSchema,
  message: 'The memory',
});

export const saveRouting = defineEndpoint({
  ...OFTEN,
  method: 'PUT',
  path: '/routing',
  summary: 'Save what was learned',
  description: 'Only over the version it was written from. `revision_mismatch` means another worker saved first: read it again and add to it.',
  body: RoutingBody,
  answer: RevisionSchema,
  message: 'Memory saved',
  errors: ['revision_mismatch'],
});

export const readSpend = defineEndpoint({
  ...OFTEN,
  method: 'GET',
  path: '/spend',
  summary: "Read today's spend",
  description: 'What all the workers spent today, which the daily limit counts.',
  answer: SpendSchema,
  message: "Today's spend",
});

export const addSpend = defineEndpoint({
  ...OFTEN,
  method: 'POST',
  path: '/spend',
  summary: "Add to today's spend",
  description: 'Adds what a call cost. It counts each time it is sent, so do not repeat it.',
  body: SpendBody,
  answer: SpendSchema,
  message: 'Spend added',
});

export const claimThrottle = defineEndpoint({
  ...OFTEN,
  method: 'POST',
  path: '/throttles/claims',
  summary: 'Claim a throttle',
  description: 'So that work that repeats is done by one worker, and not before its time.',
  body: ThrottleBody,
  answer: ClaimedSchema,
  message: 'Claim answered',
});

export const releaseThrottle = defineEndpoint({
  ...OFTEN,
  method: 'POST',
  path: '/throttles/releases',
  summary: 'Release a throttle',
  description: 'The claimed work could not be done, so another worker may try before the interval ends.',
  body: ReleaseBody,
  answer: ReleasedSchema,
  message: 'Throttle released',
});

export const savePullStatus = defineEndpoint({
  ...OFTEN,
  method: 'PUT',
  path: '/pulls/status',
  summary: 'Save the status of a pull request',
  description: 'A summary of the comment Lyzard left on it, which the dashboard shows next to the pull request.',
  body: PullStatusSchema.pick({ owner: true, repo: true, number: true, openFindings: true, updatedAt: true })
    .loose()
    .meta({ id: 'SavedPullRequestStatus', description: 'The whole status, as `PullRequestStatus`.' }),
  answer: SavedPullSchema,
  message: 'Status saved',
});

export const saveWorker = defineEndpoint({
  ...OFTEN,
  method: 'PUT',
  path: '/workers',
  summary: 'Say a worker is alive',
  description: 'Each worker says how it is every minute.',
  body: WorkerBody,
  answer: SeenSchema,
  message: 'Worker seen',
});

export const readBotStatus = defineEndpoint({
  ...OFTEN,
  method: 'GET',
  path: '/status',
  summary: 'See the queue and the workers',
  description: 'How many jobs wait, run or died, and the workers that are alive. For the operators.',
  answer: BotStatusSchema,
  message: 'The status of the bot',
});
