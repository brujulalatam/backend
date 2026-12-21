import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool, PoolClient } from 'pg';
import { newReportId, repoKey } from '@/reports/report';
import type { FixChoice, ProjectReport, ReportFix } from '@/types';

/** Fix ids look like report ids: a millisecond timestamp and a random suffix. */
export { REPORT_ID as FIX_ID } from '@/reports/report';

/**
 * What a person picks on a finding's outcome: one of the options Lyzard offered (1 to 3), or the
 * change it prepared, to be committed as it is. `fromFix` is the fix whose outcome the page showed.
 */
export type FixPick = { option: number; fromFix: string } | { apply: true; fromFix: string };

/** One finding (maybe with a pick), or every finding of the report that is not fixed or being fixed yet. */
export type FixRequest = { scope: 'finding'; findingId: string; pick?: FixPick } | { scope: 'all' };

export interface NewFix {
  report: ProjectReport;
  request: FixRequest;
  requestedBy: string;
  installationId: number;
}

/** `unavailable`: the pick is not on the finding's newest outcome (another fix answered it since). */
export type CreateFixResult = { fix: ReportFix; created: boolean } | { fix: null; created: false; unavailable?: boolean };

export type FixSaveOutcome = 'saved' | 'not-found' | 'finished' | 'mismatch';

export interface StoredFix {
  fix: ReportFix;
  installationId: number | null;
}

interface Row {
  fix: ReportFix;
  installation_id: string | null;
}

const toStored = (row: Row): StoredFix => ({ fix: row.fix, installationId: row.installation_id === null ? null : Number(row.installation_id) });

const isActive = (fix: ReportFix): boolean => fix.status === 'queued' || fix.status === 'running';

/**
 * Findings that need no new fix: those a queued or running fix covers, and those a finished fix
 * changed in a pull request it opened.
 */
export function coveredFindings(fixes: ReportFix[]): Set<string> {
  const covered = new Set<string>();
  for (const fix of fixes) {
    if (isActive(fix)) fix.findingIds.forEach((id) => covered.add(id));
    else if (fix.status === 'done' && fix.pull) fix.outcomes.filter((outcome) => outcome.status === 'fixed').forEach((outcome) => covered.add(outcome.findingId));
  }
  return covered;
}

/**
 * The pick, read from the newest finished fix that has an outcome for the finding (`fixes` newest
 * first): the option it offered, or the change it prepared. Null when that outcome has neither, or
 * is not from `pick.fromFix`: a person acts only on the outcome they read, never on a newer one.
 */
export function choiceFor(fixes: ReportFix[], findingId: string, pick: FixPick): FixChoice | null {
  for (const fix of fixes) {
    if (isActive(fix)) continue;
    const outcome = fix.outcomes.find((item) => item.findingId === findingId);
    if (!outcome) continue;
    if (fix.id !== pick.fromFix || outcome.status !== 'human') return null;
    if ('option' in pick) {
      const option = outcome.options?.[pick.option - 1];
      return option ? { kind: 'option', number: pick.option, title: option.title, detail: option.detail } : null;
    }
    return outcome.change ? { kind: 'apply', fromFix: fix.id, diff: outcome.change.diff, edits: outcome.change.edits } : null;
  }
  return null;
}

/** Fixes of project report findings (`ReportFix`), one row each. */
@Injectable()
export class FixesStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * Starts a fix unless one is already under way: a finding that a queued or running fix covers gets
   * that fix back, and "fix all" takes only the findings nothing covers yet (none: `fix` is null).
   * Locked per report, so two clicks never start two fixes. `onCreate` runs in the same transaction.
   */
  async create(input: NewFix, onCreate: (fix: ReportFix, client: PoolClient) => Promise<void>): Promise<CreateFixResult> {
    const { report } = input;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`code-review:fix:${report.id}`]);
      const existing = await this.listWith(client, report.id);
      let findingIds: string[];
      let choice: FixChoice | null = null;
      if (input.request.scope === 'finding') {
        const findingId = input.request.findingId;
        const active = existing.find((fix) => isActive(fix) && fix.findingIds.includes(findingId));
        if (active) {
          await client.query('COMMIT');
          return { fix: active, created: false };
        }
        if (input.request.pick) {
          choice = choiceFor(existing, findingId, input.request.pick);
          if (!choice) {
            await client.query('COMMIT');
            return { fix: null, created: false, unavailable: true };
          }
        }
        findingIds = [findingId];
      } else {
        const covered = coveredFindings(existing);
        findingIds = (report.result?.findings ?? []).map((finding) => finding.id).filter((id) => !covered.has(id));
        if (findingIds.length === 0) {
          await client.query('COMMIT');
          return { fix: null, created: false };
        }
      }
      const now = new Date();
      const fix: ReportFix = {
        id: newReportId(now),
        reportId: report.id,
        owner: report.owner,
        repo: report.repo,
        scope: input.request.scope,
        findingIds,
        status: 'queued',
        requestedBy: input.requestedBy,
        language: report.language,
        createdAt: now.toISOString(),
        finishedAt: null,
        error: null,
        progress: null,
        pull: null,
        outcomes: [],
        usage: null,
        choice,
      };
      await client.query(
        `INSERT INTO code_review_fixes (id, report_id, repo_key, status, installation_id, fix, created_at)
         VALUES ($1, $2, $3, 'queued', $4, $5::jsonb, $6)`,
        [fix.id, report.id, repoKey(report.owner, report.repo), input.installationId, JSON.stringify(fix), fix.createdAt],
      );
      await onCreate(fix, client);
      await client.query('COMMIT');
      return { fix, created: true };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async get(id: string): Promise<StoredFix | null> {
    const result = await this.pool.query<Row>('SELECT fix, installation_id FROM code_review_fixes WHERE id = $1', [id]);
    return result.rows[0] ? toStored(result.rows[0]) : null;
  }

  /** The report's fixes, newest first. */
  list(reportId: string): Promise<ReportFix[]> {
    return this.listWith(this.pool, reportId);
  }

  /**
   * Saves what the bot changed. The identity fields stay as created and a finished fix is never
   * changed again (a worker that lost its lease could otherwise overwrite the outcome).
   */
  async save(fix: ReportFix): Promise<FixSaveOutcome> {
    const current = await this.get(fix.id);
    if (!current) return 'not-found';
    const stored = current.fix;
    if (!isActive(stored)) return 'finished';
    if (repoKey(stored.owner, stored.repo) !== repoKey(fix.owner, fix.repo) || stored.reportId !== fix.reportId) return 'mismatch';
    const merged: ReportFix = {
      ...fix,
      id: stored.id,
      reportId: stored.reportId,
      owner: stored.owner,
      repo: stored.repo,
      scope: stored.scope,
      findingIds: stored.findingIds,
      requestedBy: stored.requestedBy,
      language: stored.language,
      createdAt: stored.createdAt,
      choice: stored.choice ?? null,
    };
    const result = await this.pool.query(
      `UPDATE code_review_fixes SET fix = $2::jsonb, status = $3, updated_at = now()
       WHERE id = $1 AND status IN ('queued', 'running')`,
      [fix.id, JSON.stringify(merged), merged.status],
    );
    return (result.rowCount ?? 0) > 0 ? 'saved' : 'finished';
  }

  private async listWith(db: Pool | PoolClient, reportId: string): Promise<ReportFix[]> {
    const result = await db.query<{ fix: ReportFix }>('SELECT fix FROM code_review_fixes WHERE report_id = $1 ORDER BY id DESC', [reportId]);
    return result.rows.map((row) => row.fix);
  }
}
