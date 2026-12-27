import { Injectable } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import type { FailedAttempt, NextJob } from '@/modules/bot/bot-jobs.interfaces';
import { waitForJob } from '@/queue/long-poll';
import { type EnqueueInput, type EnqueueResult, QueueService } from '@/queue/queue.service';

@Injectable()
export class BotJobsService {
  constructor(private readonly queue: QueueService) {}

  create(job: EnqueueInput): Promise<EnqueueResult> {
    return this.queue.enqueue(job);
  }

  /** `gone` fires when the worker hung up. */
  async next(worker: string, waitMs: number, gone: AbortSignal): Promise<NextJob> {
    const job = await waitForJob(this.queue, worker, waitMs, gone);
    if (!job || !gone.aborted) return { job };
    // Nobody is there to get it: give it back without counting the attempt.
    await this.queue.release(job.id, job.leaseToken);
    return { job: null };
  }

  async hold(id: string, leaseToken: string): Promise<{ leaseExpiresAt: string }> {
    const leaseExpiresAt = await this.queue.heartbeat(id, leaseToken);
    if (!leaseExpiresAt) throw new ApiError('lease_lost');
    return { leaseExpiresAt };
  }

  async complete(id: string, leaseToken: string): Promise<{ status: 'done' }> {
    if (!(await this.queue.complete(id, leaseToken))) throw new ApiError('lease_lost');
    return { status: 'done' };
  }

  async fail(id: string, leaseToken: string, error: string, retry: boolean): Promise<FailedAttempt> {
    const outcome = await this.queue.fail(id, leaseToken, error, retry);
    if (!outcome) throw new ApiError('lease_lost');
    return outcome;
  }
}
