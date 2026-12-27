import { defineEndpoint } from '@brujula/http';
import { BOT } from '@/access/policies';
import {
  DoneSchema,
  FailedAttemptSchema,
  FailureBody,
  HeldSchema,
  HoldBody,
  JobParams,
  LeaseBody,
  NewJobBody,
  NextJobSchema,
  QueuedJobSchema,
} from '@/modules/bot/bot-jobs.schemas';

export const BOT_JOBS = {
  path: 'bot/jobs',
  title: 'Bot: jobs',
  description: 'The queue the Lyzard bot works from. A worker holds a job while it sends heartbeats; one that goes silent for two minutes loses it.',
};

export const createJob = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Queue a job',
  description: 'What one job leaves for another: a review, a merge, a fix of the checks.',
  access: BOT,
  body: NewJobBody,
  answer: QueuedJobSchema,
  success: 'created',
  message: 'Job queued',
});

export const leaseJob = defineEndpoint({
  method: 'POST',
  path: '/leases',
  summary: 'Take the next job',
  description: 'Waits up to `waitMs` for one that can run now. When there was none, `job` is null: ask again.',
  access: BOT,
  body: LeaseBody,
  answer: NextJobSchema,
  message: 'The next job',
  record: false,
});

export const holdJob = defineEndpoint({
  method: 'POST',
  path: '/:id/heartbeats',
  summary: 'Keep holding a job',
  description: 'Say every 30 seconds that the work goes on. `lease_lost` means another worker has it: stop.',
  access: BOT,
  params: JobParams,
  body: HoldBody,
  answer: HeldSchema,
  message: 'Still yours',
  errors: ['lease_lost'],
  record: false,
});

export const completeJob = defineEndpoint({
  method: 'POST',
  path: '/:id/completion',
  summary: 'Finish a job',
  description: 'The work is done. Saying it twice with the same token is fine.',
  access: BOT,
  params: JobParams,
  body: HoldBody,
  answer: DoneSchema,
  message: 'Job finished',
  errors: ['lease_lost'],
});

export const failJob = defineEndpoint({
  method: 'POST',
  path: '/:id/failure',
  summary: 'Give up on an attempt',
  description: 'With `retry` it is queued again after a wait that grows each time, while attempts are left. Without it, or on the last one, it is dead.',
  access: BOT,
  params: JobParams,
  body: FailureBody,
  answer: FailedAttemptSchema,
  message: 'Attempt closed',
  errors: ['lease_lost'],
});
