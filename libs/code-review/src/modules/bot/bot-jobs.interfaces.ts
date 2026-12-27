import type { FinalStatus, LeasedJob } from '@/queue/queue.service';

/** The next job, or null when nothing was due while the call waited. */
export interface NextJob {
  job: LeasedJob | null;
}

export interface FailedAttempt {
  status: FinalStatus;
  /** When it is tried again; null when it is not. */
  runAfter: string | null;
}
