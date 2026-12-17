import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool, PoolClient } from 'pg';
import { KEEP_PER_REPO, newReportId, repoKey } from '@/reports/report';
import type { Language, ProjectReport } from '@/types';

export interface NewReport {
  owner: string;
  repo: string;
  branch: string;
  requestedBy: string;
  language: Language;
  installationId: number;
}

export interface StoredReport {
  report: ProjectReport;
  ledgerKey: string | null;
  installationId: number | null;
}

export type SaveOutcome = 'saved' | 'not-found' | 'finished' | 'mismatch';

interface Row {
  report: ProjectReport;
  ledger_key: string | null;
  installation_id: string | null;
}

const toStored = (row: Row): StoredReport => ({
  report: row.report,
  ledgerKey: row.ledger_key,
  installationId: row.installation_id === null ? null : Number(row.installation_id),
});

/** Whole-project review reports (Lyzard kept them as JSON files under `data/projects`). */
@Injectable()
export class ReportsStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * The repository's running or queued report, or a new queued one. Locked per repository, so two
   * requests at once never start two reviews. `onCreate` runs in the same transaction (to queue the job).
   */
  async createUnlessActive(input: NewReport, onCreate: (report: ProjectReport, client: PoolClient) => Promise<void>): Promise<{ report: ProjectReport; created: boolean }> {
    const key = repoKey(input.owner, input.repo);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`code-review:project:${key}`]);
      const active = await client.query<Row>(
        `SELECT report, ledger_key, installation_id FROM code_review_reports
         WHERE repo_key = $1 AND status IN ('queued', 'running') ORDER BY id DESC LIMIT 1`,
        [key],
      );
      if (active.rows[0]) {
        await client.query('COMMIT');
        return { report: active.rows[0].report, created: false };
      }
      const now = new Date();
      const report: ProjectReport = {
        id: newReportId(now),
        owner: input.owner,
        repo: input.repo,
        branch: input.branch,
        sha: null,
        requestedBy: input.requestedBy,
        language: input.language,
        status: 'queued',
        progress: null,
        createdAt: now.toISOString(),
        finishedAt: null,
        error: null,
        coverage: null,
        result: null,
        usage: null,
        anchor: null,
      };
      await client.query(
        `INSERT INTO code_review_reports (id, owner, repo, repo_key, branch, status, installation_id, report, created_at)
         VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7::jsonb, $8)`,
        [report.id, report.owner, report.repo, key, report.branch, input.installationId, JSON.stringify(report), report.createdAt],
      );
      await onCreate(report, client);
      // Keep the newest reports of the repository; never delete one that is still running.
      await client.query(
        `DELETE FROM code_review_reports WHERE repo_key = $1 AND status IN ('done', 'failed') AND id NOT IN (
           SELECT id FROM code_review_reports WHERE repo_key = $1 ORDER BY id DESC LIMIT $2)`,
        [key, KEEP_PER_REPO],
      );
      await client.query('COMMIT');
      return { report, created: true };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async get(id: string): Promise<StoredReport | null> {
    const result = await this.pool.query<Row>('SELECT report, ledger_key, installation_id FROM code_review_reports WHERE id = $1', [id]);
    return result.rows[0] ? toStored(result.rows[0]) : null;
  }

  /** A report of this repository only (a report id from another repository is not found). */
  async getForRepo(owner: string, repo: string, id: string): Promise<StoredReport | null> {
    const result = await this.pool.query<Row>(
      'SELECT report, ledger_key, installation_id FROM code_review_reports WHERE id = $1 AND repo_key = $2',
      [id, repoKey(owner, repo)],
    );
    return result.rows[0] ? toStored(result.rows[0]) : null;
  }

  /** Newest first. */
  async list(owner: string, repo: string, limit = KEEP_PER_REPO): Promise<ProjectReport[]> {
    const result = await this.pool.query<{ report: ProjectReport }>(
      'SELECT report FROM code_review_reports WHERE repo_key = $1 ORDER BY id DESC LIMIT $2',
      [repoKey(owner, repo), limit],
    );
    return result.rows.map((row) => row.report);
  }

  /**
   * Saves what the bot changed. The id, repository and creation fields stay as created; a finished
   * report is never changed again (a worker that lost its lease could otherwise overwrite the outcome).
   */
  async save(report: ProjectReport, ledgerKey: string | null): Promise<SaveOutcome> {
    const current = await this.get(report.id);
    if (!current) return 'not-found';
    const stored = current.report;
    if (stored.status === 'done' || stored.status === 'failed') return 'finished';
    if (repoKey(stored.owner, stored.repo) !== repoKey(report.owner, report.repo)) return 'mismatch';
    const merged: ProjectReport = {
      ...report,
      id: stored.id,
      owner: stored.owner,
      repo: stored.repo,
      branch: stored.branch,
      requestedBy: stored.requestedBy,
      language: stored.language,
      createdAt: stored.createdAt,
    };
    const result = await this.pool.query(
      `UPDATE code_review_reports SET report = $2::jsonb, status = $3, ledger_key = COALESCE($4, ledger_key), updated_at = now()
       WHERE id = $1 AND status IN ('queued', 'running')`,
      [report.id, JSON.stringify(merged), merged.status, ledgerKey],
    );
    return (result.rowCount ?? 0) > 0 ? 'saved' : 'finished';
  }
}
