/**
 * One-off import of a Lyzard `data/` directory into Postgres:
 *
 *   DATABASE_URL=postgres://... [LYZARD_STATE_SECRET=...] npm run import:lyzard -w libs/code-review -- <data dir> [--dry-run]
 *
 * - `projects/<owner>/<repo>/<id>.json` → `code_review_reports` (reports still queued or running are
 *   imported as failed, as Lyzard did at startup). With `LYZARD_STATE_SECRET` (the old instance's state
 *   secret, `GITHUB_WEBHOOK_SECRET` when it had none) finished reports get their ledger key, so the
 *   dashboard can keep checking their Stellar records.
 * - `routing.json` → `code_review_routing`.
 * - `graph/` is a cache of parsed files: not imported (the bot rebuilds it).
 *
 * Idempotent: rows that already exist are left alone, so it can run again after a partial import.
 */
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runMigrations } from '@brujula/database';
import pg from 'pg';
import { codeReviewMigrations } from '@/migrations';
import { REPORT_ID, repoKey } from '@/reports/report';
import { INTERRUPTED_MESSAGE } from '@/queue/queue.service';
import type { ProjectReport } from '@/types';

const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;

function ledgerKey(report: ProjectReport, secret: string): string {
  const id = `lyzard:project:${report.owner.toLowerCase()}/${report.repo.toLowerCase()}@${report.id}`;
  return createHmac('sha256', secret).update(id).digest('hex');
}

function readReports(root: string): ProjectReport[] {
  const dir = join(root, 'projects');
  if (!existsSync(dir)) return [];
  const reports: ProjectReport[] = [];
  for (const owner of readdirSync(dir, { withFileTypes: true })) {
    if (!owner.isDirectory() || !SEGMENT.test(owner.name)) continue;
    for (const repo of readdirSync(join(dir, owner.name), { withFileTypes: true })) {
      if (!repo.isDirectory() || !SEGMENT.test(repo.name)) continue;
      for (const file of readdirSync(join(dir, owner.name, repo.name))) {
        const id = file.replace(/\.json$/, '');
        if (!file.endsWith('.json') || !REPORT_ID.test(id)) continue;
        try {
          const report = JSON.parse(readFileSync(join(dir, owner.name, repo.name, file), 'utf8')) as ProjectReport;
          if (report.id !== id || typeof report.owner !== 'string' || typeof report.repo !== 'string') throw new Error('unexpected shape');
          reports.push(report);
        } catch (error) {
          console.warn(`skipping ${owner.name}/${repo.name}/${file}: ${(error as Error).message}`);
        }
      }
    }
  }
  return reports;
}

function readRouting(root: string): Array<[string, unknown]> {
  const path = join(root, 'routing.json');
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: number; scopes?: Record<string, unknown> };
  if (parsed.version !== 1 || typeof parsed.scopes !== 'object' || parsed.scopes === null) {
    console.warn('routing.json: unknown format, skipped');
    return [];
  }
  return Object.entries(parsed.scopes);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const dataDir = args.find((arg) => !arg.startsWith('--'));
  const databaseUrl = process.env.DATABASE_URL;
  if (!dataDir) throw new Error('usage: import-lyzard-data <lyzard data dir> [--dry-run]');
  if (!databaseUrl && !dryRun) throw new Error('DATABASE_URL is required');
  const root = resolve(dataDir);
  if (!existsSync(root)) throw new Error(`${root} does not exist`);
  const secret = process.env.LYZARD_STATE_SECRET?.trim() || null;

  const reports = readReports(root);
  const scopes = readRouting(root);
  console.log(`found ${reports.length} report(s) and ${scopes.length} routing scope(s) in ${root}`);
  if (!secret) console.log('LYZARD_STATE_SECRET is not set: imported reports show as "unrecorded" on Stellar');
  if (dryRun) return;

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    await runMigrations(pool, [codeReviewMigrations]);
    let importedReports = 0;
    let interrupted = 0;
    for (const original of reports) {
      const unfinished = original.status === 'queued' || original.status === 'running';
      const report: ProjectReport = unfinished
        ? { ...original, status: 'failed', progress: null, error: INTERRUPTED_MESSAGE, finishedAt: new Date().toISOString() }
        : original;
      const key = secret && report.status === 'done' && report.result ? ledgerKey(report, secret) : null;
      const result = await pool.query(
        `INSERT INTO code_review_reports (id, owner, repo, repo_key, branch, status, installation_id, report, ledger_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, $7::jsonb, $8, $9) ON CONFLICT (id) DO NOTHING`,
        [report.id, report.owner, report.repo, repoKey(report.owner, report.repo), report.branch, report.status, JSON.stringify(report), key, report.createdAt],
      );
      if ((result.rowCount ?? 0) > 0) {
        importedReports += 1;
        if (unfinished) interrupted += 1;
      }
    }
    let importedScopes = 0;
    for (const [scope, stats] of scopes) {
      const result = await pool.query(
        `INSERT INTO code_review_routing (scope, stats, revision) VALUES ($1, $2::jsonb, 1) ON CONFLICT (scope) DO NOTHING`,
        [scope, JSON.stringify(stats)],
      );
      importedScopes += result.rowCount ?? 0;
    }
    console.log(
      `imported ${importedReports} report(s) (${interrupted} unfinished, now failed) and ${importedScopes} routing scope(s); ` +
        `${reports.length - importedReports + scopes.length - importedScopes} already present`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(`import failed: ${(error as Error).message}`);
  process.exit(1);
});
