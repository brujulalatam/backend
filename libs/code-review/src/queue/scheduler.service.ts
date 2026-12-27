import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool } from 'pg';
import { GrantsStore } from '@/auth/grants.store';
import { SessionsStore } from '@/auth/sessions.store';
import { StateStore } from '@/bot/state.store';
import { QueueService } from '@/queue/queue.service';
import { DeliveriesStore } from '@/webhooks/deliveries.store';

/** Expired leases are looked for this often. */
const REAP_MS = 15_000;
/** Due schedules are looked for this often. */
const TICK_MS = 60_000;

/** Periodic jobs, each claimed in Postgres so only one API process queues it per interval. */
export const SCHEDULES = [
  // Lyzard's sweep of merged branches; each repository is still swept at most once a day (bot throttle).
  { name: 'sweep.branches', everyMs: 6 * 60 * 60_000, job: { type: 'sweep.branches', serialKey: 'sweep:branches', coalesce: 'sweep', maxAttempts: 2, payload: {} } },
] as const;

const PRUNE = { name: 'prune', everyMs: 60 * 60_000 };

/** Housekeeping of the queue: re-queues jobs of dead workers, queues periodic jobs, deletes old rows. */
@Injectable()
export class SchedulerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('CodeReviewScheduler');
  private timers: NodeJS.Timeout[] = [];

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly queue: QueueService,
    private readonly deliveries: DeliveriesStore,
    private readonly sessions: SessionsStore,
    private readonly state: StateStore,
    private readonly grants: GrantsStore,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.CODE_REVIEW_SCHEDULER === 'off') return;
    this.timers.push(setInterval(() => void this.reap(), REAP_MS).unref());
    this.timers.push(setInterval(() => void this.tick(), TICK_MS).unref());
    setTimeout(() => void this.tick(), 5_000).unref();
  }

  onApplicationShutdown(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  async reap(): Promise<void> {
    const count = await this.queue.reapExpired().catch((error: Error) => {
      this.logger.warn(`could not reap expired leases: ${error.message}`);
      return 0;
    });
    if (count > 0) this.logger.warn(`${count} job(s) lost their worker and went back to the queue`);
  }

  async tick(): Promise<void> {
    await this.runDue().catch((error: Error) => this.logger.warn(`scheduled work failed: ${error.message}`));
  }

  private async runDue(): Promise<void> {
    for (const schedule of SCHEDULES) {
      if (await this.claim(schedule.name, schedule.everyMs)) await this.queue.enqueue({ ...schedule.job, payload: { ...schedule.job.payload } });
    }
    if (!(await this.claim(PRUNE.name, PRUNE.everyMs))) return;
    await Promise.all([this.queue.prune(), this.deliveries.prune(), this.sessions.prune(), this.grants.prune(), this.state.prune()]);
  }

  /** True for the one caller that finds the schedule due (never run, or last run `everyMs` ago). */
  async claim(name: string, everyMs: number): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO code_review_schedule (name, last_run_at) VALUES ($1, now())
       ON CONFLICT (name) DO UPDATE SET last_run_at = now()
       WHERE code_review_schedule.last_run_at <= now() - make_interval(secs => $2)`,
      [name, everyMs / 1000],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
