import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool } from 'pg';
import { repoKey } from '@/reports/report';
import type { PullStatus } from '@/types';

/** Routing scopes kept; the least recently updated go first (Lyzard kept 1000 in its JSON file). */
export const MAX_ROUTING_SCOPES = 1000;

export interface StoredScope {
  stats: unknown;
  revision: number;
}

export interface DailySpend {
  day: string;
  spentUsd: number;
}

/** The latest a worker said about itself (for status pages and the install link's slug). */
export interface WorkerInfo {
  worker: string;
  appSlug: string;
  model: string;
  ledger: string;
  concurrency: number;
  running: number;
  startedAt: string;
  version: string;
}

/**
 * The small state Lyzard kept in memory or in files: routing memory, the day's spend, throttles of
 * periodic work, pull request statuses and the worker registry.
 */
@Injectable()
export class StateStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async getRouting(scope: string): Promise<StoredScope> {
    const result = await this.pool.query<{ stats: unknown; revision: number }>('SELECT stats, revision FROM code_review_routing WHERE scope = $1', [scope]);
    const row = result.rows[0];
    return row ? { stats: row.stats, revision: row.revision } : { stats: null, revision: 0 };
  }

  /** Saves when `revision` is still the stored one (0: never saved); false when another worker saved first. */
  async putRouting(scope: string, stats: unknown, revision: number): Promise<boolean> {
    const json = JSON.stringify(stats);
    const result =
      revision === 0
        ? await this.pool.query(
            `INSERT INTO code_review_routing (scope, stats, revision) VALUES ($1, $2::jsonb, 1) ON CONFLICT (scope) DO NOTHING`,
            [scope, json],
          )
        : await this.pool.query(
            `UPDATE code_review_routing SET stats = $2::jsonb, revision = revision + 1, updated_at = now() WHERE scope = $1 AND revision = $3`,
            [scope, json, revision],
          );
    const saved = (result.rowCount ?? 0) > 0;
    if (saved && revision === 0) await this.pruneRouting();
    return saved;
  }

  private async pruneRouting(): Promise<void> {
    await this.pool.query(
      `DELETE FROM code_review_routing WHERE scope IN (
         SELECT scope FROM code_review_routing ORDER BY updated_at DESC OFFSET $1)`,
      [MAX_ROUTING_SCOPES],
    );
  }

  async spendToday(): Promise<DailySpend> {
    const result = await this.pool.query<{ day: string; spent_usd: number }>(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, COALESCE(s.spent_usd, 0) AS spent_usd
       FROM (SELECT (now() AT TIME ZONE 'utc')::date AS day) d LEFT JOIN code_review_spend s ON s.day = d.day`,
    );
    const row = result.rows[0]!;
    return { day: row.day, spentUsd: Number(row.spent_usd) };
  }

  /** Adds to today's (UTC) total atomically, so several workers share one daily limit. */
  async addSpend(usd: number): Promise<DailySpend> {
    const result = await this.pool.query<{ day: string; spent_usd: number }>(
      `INSERT INTO code_review_spend (day, spent_usd) VALUES ((now() AT TIME ZONE 'utc')::date, $1)
       ON CONFLICT (day) DO UPDATE SET spent_usd = code_review_spend.spent_usd + EXCLUDED.spent_usd, updated_at = now()
       RETURNING to_char(day, 'YYYY-MM-DD') AS day, spent_usd`,
      [usd],
    );
    const row = result.rows[0]!;
    return { day: row.day, spentUsd: Number(row.spent_usd) };
  }

  /** Claims `key` when it was last claimed more than `intervalMs` ago (or never); one claimer wins. */
  async claimThrottle(key: string, intervalMs: number): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO code_review_throttles (key, last_at) VALUES ($1, now())
       ON CONFLICT (key) DO UPDATE SET last_at = now()
       WHERE code_review_throttles.last_at <= now() - make_interval(secs => $2)`,
      [key, intervalMs / 1000],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async releaseThrottle(key: string): Promise<void> {
    await this.pool.query('DELETE FROM code_review_throttles WHERE key = $1', [key]);
  }

  async putPullStatus(status: PullStatus): Promise<void> {
    await this.pool.query(
      `INSERT INTO code_review_pull_status (repo_key, number, status) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (repo_key, number) DO UPDATE SET status = EXCLUDED.status, updated_at = now()`,
      [repoKey(status.owner, status.repo), status.number, JSON.stringify(status)],
    );
  }

  async pullStatuses(owner: string, repo: string, numbers: readonly number[]): Promise<Map<number, PullStatus>> {
    if (numbers.length === 0) return new Map();
    const result = await this.pool.query<{ number: number; status: PullStatus }>(
      'SELECT number, status FROM code_review_pull_status WHERE repo_key = $1 AND number = ANY($2::int[])',
      [repoKey(owner, repo), [...numbers]],
    );
    return new Map(result.rows.map((row) => [row.number, row.status]));
  }

  async workerHeartbeat(info: WorkerInfo): Promise<void> {
    await this.pool.query(
      `INSERT INTO code_review_workers (worker, info, seen_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (worker) DO UPDATE SET info = EXCLUDED.info, seen_at = now()`,
      [info.worker, JSON.stringify(info)],
    );
  }

  /** Workers seen in the last `withinSeconds`, newest first. */
  async workers(withinSeconds = 300): Promise<Array<WorkerInfo & { seenAt: string }>> {
    const result = await this.pool.query<{ info: WorkerInfo; seen_at: Date }>(
      `SELECT info, seen_at FROM code_review_workers WHERE seen_at > now() - make_interval(secs => $1) ORDER BY seen_at DESC`,
      [withinSeconds],
    );
    return result.rows.map((row) => ({ ...row.info, seenAt: row.seen_at.toISOString() }));
  }

  /** The slug the newest worker reported (any age), for the install link when GITHUB_APP_SLUG is unset. */
  async latestAppSlug(): Promise<string | null> {
    const result = await this.pool.query<{ slug: string | null }>(
      `SELECT info->>'appSlug' AS slug FROM code_review_workers ORDER BY seen_at DESC LIMIT 1`,
    );
    return result.rows[0]?.slug ?? null;
  }

  async prune(): Promise<void> {
    await this.pool.query(`DELETE FROM code_review_workers WHERE seen_at < now() - interval '7 days'`);
    await this.pool.query(`DELETE FROM code_review_spend WHERE day < (now() AT TIME ZONE 'utc')::date - 90`);
    await this.pool.query(`DELETE FROM code_review_pull_status WHERE updated_at < now() - interval '180 days'`);
  }
}
