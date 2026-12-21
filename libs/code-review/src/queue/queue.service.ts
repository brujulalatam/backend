import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool, PoolClient } from 'pg';

/** How long a lease lasts without a heartbeat. The bot extends it every 30 seconds. */
export const LEASE_SECONDS = 120;

/** Default attempts before a job is dead-lettered. */
export const DEFAULT_MAX_ATTEMPTS = 5;

/** The job type of whole-project reviews: a dead one fails its report. */
export const PROJECT_JOB = 'repo.project';

/** Shown on a report whose job died with its worker (Lyzard said the same after a restart). */
export const INTERRUPTED_MESSAGE = 'Lyzard restarted while this review was running. Start it again.';

/** The job type of report fixes: a dead one fails its fix. */
export const FIX_JOB = 'repo.fix';

/** Shown on a fix whose job died with its worker, or could not run at all. */
export const FIX_INTERRUPTED_MESSAGE = 'Lyzard restarted while this fix was running. Ask for it again.';
export const FIX_DEAD_MESSAGE = 'The fix could not run. Ask for it again.';

/** Retry delay after the given number of attempts: 30 s, 1 min, 2 min, ... up to 15 min. */
export function backoffSeconds(attempts: number): number {
  return Math.min(900, 30 * 2 ** Math.max(0, attempts - 1));
}

/** One queued unit of work, as `jobs/next` hands it to the bot. */
export interface LeasedJob {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
  leaseToken: string;
  leaseExpiresAt: string;
  serialKey: string | null;
  createdAt: string;
}

export interface EnqueueInput {
  type: string;
  payload: unknown;
  /** Jobs with the same key run one at a time, in the order they became due (one pull request). */
  serialKey?: string | null;
  /** A queued job with the same serial key and tag is replaced instead of queued twice. */
  coalesce?: string | null;
  delayMs?: number;
  /** With `coalesce`: also push the queued job's start to `delayMs` from now (debounce). */
  debounce?: boolean;
  maxAttempts?: number;
  /** The same key never queues a second job (retried senders); the first job's id is returned. */
  dedupeKey?: string | null;
}

export interface EnqueueResult {
  id: string;
  coalesced: boolean;
  /** True when `dedupeKey` was seen before and nothing was queued. */
  duplicate: boolean;
}

export type FinalStatus = 'queued' | 'done' | 'dead' | 'superseded';

interface JobRow {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
  max_attempts: number;
  lease_token: string;
  lease_expires_at: Date;
  serial_key: string | null;
  created_at: Date;
}

type Queryable = Pick<Pool, 'query'> | PoolClient;

const UNIQUE_VIOLATION = '23505';

/** The composite key of the coalescing index: the tag only means something within a serial key. */
export const coalesceKey = (serialKey: string | null | undefined, tag: string | null | undefined): string | null =>
  tag ? `${serialKey ?? ''}|${tag}` : null;

/**
 * The status a job goes to when an attempt ends without success: dead after its last attempt or when a
 * retry cannot help, superseded when a newer job with the same coalescing key is queued (it replaces
 * this one, like Lyzard's queue replaced pending duplicates), queued again otherwise.
 */
const NEXT_STATUS = `CASE
    WHEN NOT $RETRY OR j.attempts >= j.max_attempts THEN 'dead'
    WHEN j.coalesce_key IS NOT NULL AND EXISTS (
      SELECT 1 FROM code_review_jobs q WHERE q.coalesce_key = j.coalesce_key AND q.status = 'queued' AND q.id <> j.id
    ) THEN 'superseded'
    ELSE 'queued'
  END`;

/** Back to the queue, unless a newer job with the same coalescing key replaced it meanwhile. */
const SUPERSEDED_OR_QUEUED = `CASE
    WHEN j.coalesce_key IS NOT NULL AND EXISTS (
      SELECT 1 FROM code_review_jobs q WHERE q.coalesce_key = j.coalesce_key AND q.status = 'queued' AND q.id <> j.id
    ) THEN 'superseded'
    ELSE 'queued'
  END`;

/**
 * The job queue in Postgres. Jobs are leased with `FOR UPDATE SKIP LOCKED`; a job whose serial key
 * has a running job, or an older due job, is not leasable, so the jobs of one pull request run one at a
 * time and in order (Lyzard's in-process queue did the same per pull request).
 */
@Injectable()
export class QueueService {
  /** Emits `job` whenever something may have become leasable, to wake long polls early. */
  readonly events = new EventEmitter();

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    this.events.setMaxListeners(0);
  }

  async enqueue(input: EnqueueInput, db?: Queryable): Promise<EnqueueResult> {
    if (input.dedupeKey) {
      const result = await this.withTransaction(db, async (client) => {
        const claimed = await client.query<{ job_id: string | null }>(
          `INSERT INTO code_review_job_dedupe (dedupe_key, job_id) VALUES ($1, NULL)
           ON CONFLICT (dedupe_key) DO NOTHING RETURNING job_id`,
          [input.dedupeKey],
        );
        if (claimed.rowCount === 0) {
          const seen = await client.query<{ job_id: string | null }>('SELECT job_id FROM code_review_job_dedupe WHERE dedupe_key = $1', [input.dedupeKey]);
          return { id: String(seen.rows[0]?.job_id ?? ''), coalesced: false, duplicate: true };
        }
        const queued = await this.insert(input, client);
        await client.query('UPDATE code_review_job_dedupe SET job_id = $2 WHERE dedupe_key = $1', [input.dedupeKey, queued.id]);
        return queued;
      });
      if (!result.duplicate) this.events.emit('job');
      return result;
    }
    const result = await this.insert(input, db ?? this.pool);
    this.events.emit('job');
    return result;
  }

  private async insert(input: EnqueueInput, db: Queryable): Promise<EnqueueResult> {
    const key = coalesceKey(input.serialKey, input.coalesce);
    const delaySeconds = Math.max(0, input.delayMs ?? 0) / 1000;
    const result = await db.query<{ id: string; coalesced: boolean }>(
      `INSERT INTO code_review_jobs (type, payload, serial_key, coalesce_key, max_attempts, run_after)
       VALUES ($1, $2::jsonb, $3, $4, $5, now() + make_interval(secs => $6))
       ON CONFLICT (coalesce_key) WHERE status = 'queued' AND coalesce_key IS NOT NULL
       DO UPDATE SET payload = EXCLUDED.payload, type = EXCLUDED.type, max_attempts = EXCLUDED.max_attempts,
         run_after = CASE WHEN $7 THEN EXCLUDED.run_after ELSE code_review_jobs.run_after END,
         updated_at = now()
       RETURNING id::text, (xmax <> 0) AS coalesced`,
      [
        input.type,
        JSON.stringify(input.payload ?? {}),
        input.serialKey ?? null,
        key,
        input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        delaySeconds,
        Boolean(input.debounce),
      ],
    );
    const row = result.rows[0]!;
    return { id: row.id, coalesced: row.coalesced, duplicate: false };
  }

  /** Leases the next due job for `worker`, or null when none can run now. */
  async lease(worker: string, leaseSeconds = LEASE_SECONDS): Promise<LeasedJob | null> {
    const result = await this.pool.query<JobRow>(
      `WITH candidate AS (
         SELECT j.id FROM code_review_jobs j
         WHERE j.status = 'queued' AND j.run_after <= now()
           AND (j.serial_key IS NULL OR (
             NOT EXISTS (SELECT 1 FROM code_review_jobs r WHERE r.serial_key = j.serial_key AND r.status = 'running')
             AND NOT EXISTS (
               SELECT 1 FROM code_review_jobs e
               WHERE e.serial_key = j.serial_key AND e.status = 'queued' AND e.run_after <= now()
                 AND (e.run_after, e.id) < (j.run_after, j.id))))
         ORDER BY j.run_after, j.id
         LIMIT 1
         FOR UPDATE OF j SKIP LOCKED
       )
       UPDATE code_review_jobs SET status = 'running', attempts = code_review_jobs.attempts + 1,
         lease_owner = $1, lease_token = $2, lease_expires_at = now() + make_interval(secs => $3),
         started_at = now(), updated_at = now()
       FROM candidate WHERE code_review_jobs.id = candidate.id
       RETURNING code_review_jobs.id::text, code_review_jobs.type, code_review_jobs.payload, code_review_jobs.attempts,
         code_review_jobs.max_attempts, code_review_jobs.lease_token, code_review_jobs.lease_expires_at,
         code_review_jobs.serial_key, code_review_jobs.created_at`,
      [worker.slice(0, 200), randomUUID(), leaseSeconds],
    );
    const row = result.rows[0];
    return row ? toLeased(row) : null;
  }

  /** Extends a lease; null when the token no longer holds it. */
  async heartbeat(id: string, leaseToken: string, leaseSeconds = LEASE_SECONDS): Promise<string | null> {
    const result = await this.pool.query<{ lease_expires_at: Date }>(
      `UPDATE code_review_jobs SET lease_expires_at = now() + make_interval(secs => $3), updated_at = now()
       WHERE id = $1 AND lease_token = $2 AND status = 'running' RETURNING lease_expires_at`,
      [id, leaseToken, leaseSeconds],
    );
    return result.rows[0]?.lease_expires_at.toISOString() ?? null;
  }

  /** Marks a leased job done. Idempotent for the same token; false when the lease was lost. */
  async complete(id: string, leaseToken: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE code_review_jobs SET status = 'done', finished_at = now(), updated_at = now(), last_error = NULL,
         lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 AND lease_token = $2 AND status = 'running'`,
      [id, leaseToken],
    );
    if ((result.rowCount ?? 0) > 0) {
      this.events.emit('job');
      return true;
    }
    return (await this.statusFor(id, leaseToken)) === 'done';
  }

  /**
   * Ends a failed attempt: queued again with a backoff when `retry` and attempts remain, else dead.
   * Null when the lease was lost.
   */
  async fail(id: string, leaseToken: string, error: string, retry: boolean): Promise<{ status: FinalStatus; runAfter: string | null } | null> {
    const rows = await this.retryOnUniqueViolation(() =>
      this.pool.query<{ status: FinalStatus; run_after: Date; type: string; payload: unknown }>(
        `UPDATE code_review_jobs j SET status = ${NEXT_STATUS.replace('$RETRY', '$4')},
           run_after = now() + make_interval(secs => LEAST(900, 30 * power(2, GREATEST(0, j.attempts - 1)))),
           last_error = $3, lease_owner = NULL, lease_expires_at = NULL, updated_at = now(),
           lease_token = CASE WHEN ${NEXT_STATUS.replace('$RETRY', '$4')} = 'queued' THEN NULL ELSE j.lease_token END,
           finished_at = CASE WHEN ${NEXT_STATUS.replace('$RETRY', '$4')} = 'queued' THEN NULL ELSE now() END
         WHERE j.id = $1 AND j.lease_token = $2 AND j.status = 'running'
         RETURNING j.status, j.run_after, j.type, j.payload`,
        [id, leaseToken, error.slice(0, 2000), retry],
      ),
    );
    const row = rows.rows[0];
    if (!row) {
      const status = await this.statusFor(id, leaseToken);
      return status === 'dead' || status === 'superseded' ? { status, runAfter: null } : null;
    }
    if (row.status === 'dead') {
      await this.failDeadReports([{ type: row.type, payload: row.payload }], 'The review could not run. Start it again.');
      await this.failDeadFixes([{ type: row.type, payload: row.payload }], FIX_DEAD_MESSAGE);
    }
    if (row.status === 'queued') this.events.emit('job');
    return { status: row.status, runAfter: row.status === 'queued' ? row.run_after.toISOString() : null };
  }

  /**
   * Gives a job back without counting the attempt (the long poll that leased it was gone before the
   * job could be sent).
   */
  async release(id: string, leaseToken: string): Promise<void> {
    await this.retryOnUniqueViolation(() =>
      this.pool.query(
        `UPDATE code_review_jobs j SET status = ${SUPERSEDED_OR_QUEUED}, attempts = GREATEST(0, j.attempts - 1),
           lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = now()
         WHERE j.id = $1 AND j.lease_token = $2 AND j.status = 'running'`,
        [id, leaseToken],
      ),
    );
    this.events.emit('job');
  }

  /** Puts jobs whose worker stopped heartbeating back in the queue (or dead-letters them). */
  async reapExpired(): Promise<number> {
    const result = await this.retryOnUniqueViolation(() =>
      this.pool.query<{ status: FinalStatus; type: string; payload: unknown }>(
        `UPDATE code_review_jobs j SET status = ${NEXT_STATUS.replace('$RETRY', 'true')},
           run_after = now() + make_interval(secs => LEAST(900, 30 * power(2, GREATEST(0, j.attempts - 1)))),
           last_error = 'lease expired: the worker stopped or lost the backend',
           lease_owner = NULL, lease_expires_at = NULL, updated_at = now(),
           lease_token = CASE WHEN ${NEXT_STATUS.replace('$RETRY', 'true')} = 'queued' THEN NULL ELSE j.lease_token END,
           finished_at = CASE WHEN ${NEXT_STATUS.replace('$RETRY', 'true')} = 'queued' THEN NULL ELSE now() END
         WHERE j.status = 'running' AND j.lease_expires_at < now()
         RETURNING j.status, j.type, j.payload`,
      ),
    );
    const dead = result.rows.filter((row) => row.status === 'dead');
    if (dead.length > 0) {
      await this.failDeadReports(dead, INTERRUPTED_MESSAGE);
      await this.failDeadFixes(dead, FIX_INTERRUPTED_MESSAGE);
    }
    if (result.rows.some((row) => row.status === 'queued')) this.events.emit('job');
    return result.rowCount ?? 0;
  }

  /** Counts per status and type, for the bot status endpoint. */
  async stats(): Promise<Array<{ type: string; status: string; count: number; oldest: string | null }>> {
    const result = await this.pool.query<{ type: string; status: string; count: string; oldest: Date | null }>(
      `SELECT type, status, count(*) AS count, min(created_at) AS oldest FROM code_review_jobs
       WHERE status IN ('queued', 'running', 'dead') GROUP BY type, status ORDER BY type, status`,
    );
    return result.rows.map((row) => ({ type: row.type, status: row.status, count: Number(row.count), oldest: row.oldest?.toISOString() ?? null }));
  }

  /** Deletes finished jobs and old dedupe keys. */
  async prune(): Promise<void> {
    await this.pool.query(
      `DELETE FROM code_review_jobs WHERE (status IN ('done', 'superseded') AND finished_at < now() - interval '7 days')
         OR (status = 'dead' AND finished_at < now() - interval '30 days')`,
    );
    await this.pool.query(`DELETE FROM code_review_job_dedupe WHERE created_at < now() - interval '7 days'`);
  }

  private async statusFor(id: string, leaseToken: string): Promise<string | null> {
    const result = await this.pool.query<{ status: string }>('SELECT status FROM code_review_jobs WHERE id = $1 AND lease_token = $2', [id, leaseToken]);
    return result.rows[0]?.status ?? null;
  }

  /** A project review whose job died will never finish: its report says so. */
  private async failDeadReports(rows: Array<{ type: string; payload: unknown }>, message: string): Promise<void> {
    const ids = rows
      .filter((row) => row.type === PROJECT_JOB)
      .map((row) => (row.payload as { reportId?: unknown } | null)?.reportId)
      .filter((id): id is string => typeof id === 'string');
    if (ids.length === 0) return;
    await this.pool.query(
      `UPDATE code_review_reports SET status = 'failed', updated_at = now(),
         report = report || jsonb_build_object('status', 'failed', 'progress', NULL, 'error', $2::text,
           'finishedAt', to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
       WHERE id = ANY($1::text[]) AND status IN ('queued', 'running')`,
      [ids, message],
    );
  }

  /** A fix whose job died will never finish: it says so, and its findings can be fixed again. */
  private async failDeadFixes(rows: Array<{ type: string; payload: unknown }>, message: string): Promise<void> {
    const ids = rows
      .filter((row) => row.type === FIX_JOB)
      .map((row) => (row.payload as { fixId?: unknown } | null)?.fixId)
      .filter((id): id is string => typeof id === 'string');
    if (ids.length === 0) return;
    await this.pool.query(
      `UPDATE code_review_fixes SET status = 'failed', updated_at = now(),
         fix = fix || jsonb_build_object('status', 'failed', 'progress', NULL, 'error', $2::text,
           'finishedAt', to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
       WHERE id = ANY($1::text[]) AND status IN ('queued', 'running')`,
      [ids, message],
    );
  }

  /** A newer job with the same coalescing key can appear between the check and the update: try again. */
  private async retryOnUniqueViolation<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        if ((error as { code?: string }).code !== UNIQUE_VIOLATION || attempt >= 3) throw error;
      }
    }
  }

  private async withTransaction<T>(db: Queryable | undefined, work: (client: Queryable) => Promise<T>): Promise<T> {
    // Inside a caller's transaction the caller owns BEGIN/COMMIT.
    if (db && 'release' in db) return work(db);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

function toLeased(row: JobRow): LeasedJob {
  return {
    id: row.id,
    type: row.type,
    payload: row.payload,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at.toISOString(),
    serialKey: row.serial_key,
    createdAt: row.created_at.toISOString(),
  };
}
