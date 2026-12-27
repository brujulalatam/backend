import { doc, isoTime } from '@brujula/http';
import { z } from 'zod';
import type { UserToken } from '@/auth/grants.store';
import type { DailySpend, StoredScope, WorkerInfo } from '@/bot/state.store';
import { words } from '@/modules/bot/bot-jobs.schemas';
import type { BotStatus } from '@/modules/bot/bot-state.interfaces';

const whole = (description: string, example: number) => doc(z.number().int().min(0), description, example);
const scope = words(300, 'What the memory is about.', 'acme/app');

export const InstallationsSchema = z.object({ enabled: doc(z.array(z.number().int()), 'The installations of approved people.', [42]) });

export const PersonIdParams = z.object({
  id: doc(z.string().regex(/^[1-9]\d{0,14}$/).transform(Number), 'The numeric id of the person on GitHub.', '583231'),
});
export const UserTokenSchema = z.object({
  token: doc(z.string(), 'A GitHub token of the person, renewed if it was about to expire.', 'ghu_…'),
  login: doc(z.string(), 'Their user name.', 'ana'),
}) satisfies z.ZodType<UserToken>;

export const RoutingQuery = z.object({ scope });
export const RoutingSchema = z.object({
  stats: doc(z.unknown(), 'What was learned there; null when nothing yet.', { reviews: 12 }),
  revision: whole('Which version it is. Send it back when saving.', 4),
}) satisfies z.ZodType<StoredScope>;
export const RoutingBody = z.strictObject({
  scope,
  stats: doc(z.record(z.string(), z.unknown()), 'What was learned.', { reviews: 13 }),
  revision: whole('The version it was written from; 0 when there was none.', 4),
});
export const RevisionSchema = z.object({ revision: whole('The version it has now.', 5) });

export const SpendSchema = z.object({
  day: doc(z.string(), 'The day, in UTC.', '2026-12-27'),
  spentUsd: doc(z.number(), 'What all the workers spent that day, in dollars.', 3.2),
}) satisfies z.ZodType<DailySpend>;
export const SpendBody = z.strictObject({ usd: doc(z.number().min(0).max(10_000), 'What to add, in dollars.', 0.12) });

const throttleKey = words(300, 'What is being throttled.', 'sweep:acme/app');
export const ThrottleBody = z.strictObject({
  key: throttleKey,
  intervalMs: doc(z.number().int().min(1).max(30 * 86_400_000), 'How long until it can be claimed again.', 86_400_000),
});
export const ClaimedSchema = z.object({ claimed: doc(z.boolean(), 'Whether this worker got it. False: somebody did less than that long ago.') });
export const ReleaseBody = z.strictObject({ key: throttleKey });
export const ReleasedSchema = z.object({ released: doc(z.literal(true), 'It can be claimed again.') });

export const SavedPullSchema = z.object({ status: doc(z.literal('saved'), 'It was saved.') });

const workerShape = {
  worker: words(200, 'Which worker.', 'vps-1'),
  appSlug: doc(z.string().max(100), 'The name of its GitHub App.', 'lyzard'),
  model: doc(z.string().max(100), 'What it writes with.', 'lyzard-large'),
  ledger: doc(z.string().max(100), 'Where it records.', 'stellar:testnet'),
  concurrency: whole('How many jobs it can run at once.', 2),
  running: whole('How many it is running.', 1),
  startedAt: doc(z.string().max(40), 'When it started.', '2026-12-27T14:05:00.000Z'),
  version: doc(z.string().max(40), 'Its version.', '1.8.0'),
};
export const WorkerBody = z.strictObject(workerShape) satisfies z.ZodType<WorkerInfo>;
export const SeenSchema = z.object({ seen: doc(z.literal(true), 'The worker counts as alive for five minutes.') });

export const BotStatusSchema = z.object({
  jobs: doc(
    z.array(
      z.object({
        type: doc(z.string(), 'The kind of job.', 'pr.review-request'),
        status: doc(z.string(), 'Where they are.', 'queued'),
        count: whole('How many.', 3),
        oldest: isoTime('When the oldest was queued.').nullable(),
      }),
    ),
    'The jobs that did not finish, by type and state.',
  ),
  workers: doc(z.array(z.object({ ...workerShape, seenAt: isoTime('When it last said it was alive.') })), 'The workers seen in the last five minutes.'),
}) satisfies z.ZodType<BotStatus>;
