import { Res } from '@nestjs/common';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Response } from 'express';
import { BOT_JOBS, completeJob, createJob, failJob, holdJob, leaseJob } from '@/modules/bot/bot-jobs.docs';
import { BotJobsService } from '@/modules/bot/bot-jobs.service';

/** Fires when the caller hangs up before it got its answer. */
function hangUp(response: Response): AbortSignal {
  const gone = new AbortController();
  response.on('close', () => {
    if (!response.writableFinished) gone.abort();
  });
  return gone.signal;
}

@UnavailableActions({
  list: 'Jobs are taken, not listed: how many wait is at GET /api/v2/bot/status.',
  get: 'A job is only seen by the worker that takes it.',
  update: 'A job changes with a heartbeat, its completion or its failure.',
  remove: 'Finished jobs are deleted on their own after a week.',
})
@ApiResource(BOT_JOBS)
export class BotJobsController {
  constructor(private readonly jobs: BotJobsService) {}

  @ApiEndpoint(createJob)
  create(@Input() { body }: InputOf<typeof createJob>) {
    return this.jobs.create(body);
  }

  @ApiEndpoint(leaseJob)
  lease(@Input() { body }: InputOf<typeof leaseJob>, @Res({ passthrough: true }) response: Response) {
    return this.jobs.next(body.worker, body.waitMs, hangUp(response));
  }

  @ApiEndpoint(holdJob)
  hold(@Input() { params, body }: InputOf<typeof holdJob>) {
    return this.jobs.hold(params.id, body.leaseToken);
  }

  @ApiEndpoint(completeJob)
  complete(@Input() { params, body }: InputOf<typeof completeJob>) {
    return this.jobs.complete(params.id, body.leaseToken);
  }

  @ApiEndpoint(failJob)
  fail(@Input() { params, body }: InputOf<typeof failJob>) {
    return this.jobs.fail(params.id, body.leaseToken, body.error, body.retry);
  }
}
