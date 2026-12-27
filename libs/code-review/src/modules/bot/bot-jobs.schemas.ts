import { doc, isoTime } from '@brujula/http';
import { z } from 'zod';
import type { FailedAttempt, NextJob } from '@/modules/bot/bot-jobs.interfaces';
import type { EnqueueResult, LeasedJob } from '@/queue/queue.service';

export const words = (max: number, description: string, example: string) => doc(z.string().min(1).max(max), description, example);
const jobType = doc(z.string().regex(/^[a-z][a-z0-9.-]{1,63}$/), 'What kind of work it is.', 'pr.review-request');
const payload = doc(z.record(z.string(), z.unknown()), 'What the work needs to know. Each type has its own.', { installationId: 42 });
const leaseToken = words(100, 'What proves that this worker holds the job.', '1f0c…');

export const JobParams = z.object({ id: doc(z.string().regex(/^\d{1,18}$/), 'The id of the job.', '1201') });

export const NewJobBody = z.strictObject({
  type: jobType,
  payload,
  serialKey: words(300, 'Jobs with the same key run one at a time.', 'acme/app#7').nullish(),
  coalesce: words(100, 'A queued job with the same key and tag is replaced instead of queued twice.', 'review').nullish(),
  delayMs: doc(z.number().int().min(0).max(86_400_000).optional(), 'How long to wait before it is due.', 30_000),
  debounce: doc(z.boolean().optional(), 'With `coalesce`: also start the wait again.'),
  maxAttempts: doc(z.number().int().min(1).max(10).optional(), 'How many times it is tried. Five without it.', 3),
  dedupeKey: words(500, 'The same key never queues a second job.', 'review:acme/app#7:9f8e7d6').nullish(),
});

export const QueuedJobSchema = z.object({
  id: doc(z.string(), 'The job.', '1201'),
  coalesced: doc(z.boolean(), 'Whether it replaced one that waited.'),
  duplicate: doc(z.boolean(), 'Whether it had been queued before, so nothing was done.'),
}) satisfies z.ZodType<EnqueueResult>;

export const LeaseBody = z.strictObject({
  worker: words(200, 'Which worker asks.', 'vps-1'),
  waitMs: doc(z.number().int().min(0).max(60_000).default(25_000), 'How long to wait for one, up to 25 seconds.', 25_000),
});

const LeasedJobSchema = z
  .object({
    id: doc(z.string(), 'The job.', '1201'),
    type: jobType,
    payload: doc(z.unknown(), 'What the work needs to know.', { installationId: 42 }),
    attempts: doc(z.number().int(), 'Which attempt this is.', 1),
    maxAttempts: doc(z.number().int(), 'How many there are.', 5),
    leaseToken,
    leaseExpiresAt: isoTime('Until when the job is held without a heartbeat.'),
    serialKey: doc(z.string().nullable(), 'The key it shares with the jobs that wait for it.', 'acme/app#7'),
    createdAt: isoTime('When it was queued.'),
  })
  .meta({ id: 'LeasedJob' }) satisfies z.ZodType<LeasedJob>;

export const NextJobSchema = z.object({ job: LeasedJobSchema.nullable() }) satisfies z.ZodType<NextJob>;

export const HoldBody = z.strictObject({ leaseToken });
export const HeldSchema = z.object({ leaseExpiresAt: isoTime('Until when the job is held now.') });
export const DoneSchema = z.object({ status: doc(z.literal('done'), 'It does not run again.') });

export const FailureBody = z.strictObject({
  leaseToken,
  error: doc(z.string().max(10_000).default(''), 'What went wrong, for the operators.', 'GitHub answered 502'),
  retry: doc(z.boolean().default(true), 'Whether trying again could help.'),
});

export const FailedAttemptSchema = z.object({
  status: doc(z.enum(['queued', 'done', 'dead', 'superseded']), '`queued` is tried again; `dead` is not; `superseded` was replaced by a newer one.', 'queued'),
  runAfter: isoTime('When it is tried again; null when it is not.').nullable(),
}) satisfies z.ZodType<FailedAttempt>;
