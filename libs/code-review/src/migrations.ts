import type { MigrationSet } from '@brujula/database';

/**
 * Tables owned by the code review module: GitHub deliveries, the job queue the bot works from, and
 * every piece of data Lyzard used to keep on disk or in memory (project reports, routing memory,
 * daily spend, sweep throttles), plus pull request statuses and dashboard sign-in sessions.
 */
export const codeReviewMigrations: MigrationSet = {
  module: 'code-review',
  migrations: [
    {
      name: '0001_init',
      sql: `
        CREATE TABLE IF NOT EXISTS code_review_deliveries (
          delivery_id TEXT PRIMARY KEY,
          event TEXT NOT NULL,
          action TEXT,
          installation_id BIGINT,
          repository TEXT,
          job_id BIGINT,
          received_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS code_review_deliveries_received ON code_review_deliveries (received_at);

        CREATE TABLE IF NOT EXISTS code_review_jobs (
          id BIGSERIAL PRIMARY KEY,
          type TEXT NOT NULL,
          payload JSONB NOT NULL,
          status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'dead', 'superseded')),
          serial_key TEXT,
          coalesce_key TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
          run_after TIMESTAMPTZ NOT NULL DEFAULT now(),
          lease_owner TEXT,
          lease_token TEXT,
          lease_expires_at TIMESTAMPTZ,
          last_error TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          started_at TIMESTAMPTZ,
          finished_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS code_review_jobs_due ON code_review_jobs (run_after, id) WHERE status = 'queued';
        CREATE INDEX IF NOT EXISTS code_review_jobs_serial_queued ON code_review_jobs (serial_key, run_after, id) WHERE status = 'queued';
        CREATE INDEX IF NOT EXISTS code_review_jobs_serial_running ON code_review_jobs (serial_key) WHERE status = 'running';
        CREATE INDEX IF NOT EXISTS code_review_jobs_lease ON code_review_jobs (lease_expires_at) WHERE status = 'running';
        CREATE INDEX IF NOT EXISTS code_review_jobs_finished ON code_review_jobs (finished_at) WHERE status IN ('done', 'dead', 'superseded');
        CREATE UNIQUE INDEX IF NOT EXISTS code_review_jobs_coalesce ON code_review_jobs (coalesce_key)
          WHERE status = 'queued' AND coalesce_key IS NOT NULL;

        CREATE TABLE IF NOT EXISTS code_review_job_dedupe (
          dedupe_key TEXT PRIMARY KEY,
          job_id BIGINT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );

        CREATE TABLE IF NOT EXISTS code_review_schedule (
          name TEXT PRIMARY KEY,
          last_run_at TIMESTAMPTZ NOT NULL
        );

        CREATE TABLE IF NOT EXISTS code_review_reports (
          id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          repo TEXT NOT NULL,
          repo_key TEXT NOT NULL,
          branch TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
          installation_id BIGINT,
          report JSONB NOT NULL,
          ledger_key TEXT,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS code_review_reports_repo ON code_review_reports (repo_key, id DESC);

        CREATE TABLE IF NOT EXISTS code_review_routing (
          scope TEXT PRIMARY KEY,
          stats JSONB NOT NULL,
          revision INTEGER NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );

        CREATE TABLE IF NOT EXISTS code_review_spend (
          day DATE PRIMARY KEY,
          spent_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );

        CREATE TABLE IF NOT EXISTS code_review_throttles (
          key TEXT PRIMARY KEY,
          last_at TIMESTAMPTZ NOT NULL
        );

        CREATE TABLE IF NOT EXISTS code_review_pull_status (
          repo_key TEXT NOT NULL,
          number INTEGER NOT NULL,
          status JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (repo_key, number)
        );

        CREATE TABLE IF NOT EXISTS code_review_workers (
          worker TEXT PRIMARY KEY,
          info JSONB NOT NULL,
          seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );

        CREATE TABLE IF NOT EXISTS code_review_sessions (
          id TEXT PRIMARY KEY,
          token_hash TEXT UNIQUE,
          user_id BIGINT NOT NULL,
          login TEXT NOT NULL,
          user_json JSONB NOT NULL,
          github_token_enc TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          revoked_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS code_review_sessions_expires ON code_review_sessions (expires_at);

        CREATE TABLE IF NOT EXISTS code_review_tickets (
          ticket_hash TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES code_review_sessions (id) ON DELETE CASCADE,
          expires_at TIMESTAMPTZ NOT NULL,
          used_at TIMESTAMPTZ
        );
      `,
    },
    {
      // Sign-in tickets are bound to the browser that started sign-in (login CSRF): only the holder of
      // the nonce whose SHA-256 is stored here can redeem one. Tickets live 60 s, so old ones just go.
      name: '0002_ticket_nonce',
      sql: `
        DELETE FROM code_review_tickets;
        ALTER TABLE code_review_tickets ADD COLUMN nonce_hash TEXT NOT NULL;
      `,
    },
    {
      // Fixes asked for from a project report. Reports never change once finished (their digest is on
      // Stellar), so what happened to each finding lives here; deleting a report deletes its fixes.
      name: '0003_report_fixes',
      sql: `
        CREATE TABLE IF NOT EXISTS code_review_fixes (
          id TEXT PRIMARY KEY,
          report_id TEXT NOT NULL REFERENCES code_review_reports (id) ON DELETE CASCADE,
          repo_key TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
          installation_id BIGINT,
          fix JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS code_review_fixes_report ON code_review_fixes (report_id, id DESC);
      `,
    },
  ],
};
