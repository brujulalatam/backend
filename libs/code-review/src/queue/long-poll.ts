import type { LeasedJob, QueueService } from '@/queue/queue.service';

/** Longest a `jobs/next` call is held open. */
export const MAX_WAIT_MS = 25_000;
/** Checked again at least this often, for jobs that became due (delays, backoffs) without an event. */
const RECHECK_MS = 1_000;

/**
 * Leases a job for `worker`, waiting up to `waitMs` for one: woken at once when a job is queued in this
 * process, rechecked every second otherwise (jobs queued by another API process, delayed jobs).
 */
export async function waitForJob(queue: QueueService, worker: string, waitMs: number, signal: AbortSignal): Promise<LeasedJob | null> {
  const deadline = Date.now() + Math.max(0, Math.min(MAX_WAIT_MS, waitMs));
  for (;;) {
    const job = await queue.lease(worker);
    if (job) return job;
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal.aborted) return null;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        queue.events.off('job', done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(remaining, RECHECK_MS));
      queue.events.on('job', done);
      signal.addEventListener('abort', done, { once: true });
    });
    if (signal.aborted) return null;
  }
}
