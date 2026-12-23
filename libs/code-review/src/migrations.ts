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
    {
      // The waitlist (src/access). Until now the GitHub App was private to the organization, so every
      // installation seen so far is the team's and keeps working. People all start on the waitlist, the ones who
      // had signed in already listed for the admins (CODE_REVIEW_ADMIN_IDS).
      name: '0004_access',
      sql: `
        CREATE TABLE IF NOT EXISTS code_review_access (
          user_id BIGINT PRIMARY KEY,
          login TEXT NOT NULL,
          name TEXT,
          avatar_url TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'blocked')),
          requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          decided_at TIMESTAMPTZ,
          decided_by TEXT
        );
        CREATE TABLE IF NOT EXISTS code_review_installations (
          installation_id BIGINT PRIMARY KEY,
          account_id BIGINT,
          account_login TEXT NOT NULL,
          installed_by BIGINT,
          trusted BOOLEAN NOT NULL DEFAULT false,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS code_review_access_wallets (
          wallet TEXT PRIMARY KEY,
          user_id BIGINT NOT NULL,
          linked_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        INSERT INTO code_review_access (user_id, login, name, avatar_url)
          SELECT DISTINCT ON (user_id) user_id, login, user_json->>'name', COALESCE(user_json->>'avatarUrl', '')
          FROM code_review_sessions ORDER BY user_id, created_at DESC
          ON CONFLICT DO NOTHING;
        INSERT INTO code_review_installations (installation_id, account_login, trusted)
          SELECT installation_id, COALESCE(max(login), ''), true FROM (
            SELECT installation_id, split_part(repository, '/', 1) AS login FROM code_review_deliveries WHERE installation_id IS NOT NULL
            UNION ALL
            SELECT installation_id, owner FROM code_review_reports WHERE installation_id IS NOT NULL
            UNION ALL
            SELECT installation_id, NULL FROM code_review_fixes WHERE installation_id IS NOT NULL
          ) seen GROUP BY installation_id
          ON CONFLICT DO NOTHING;
      `,
    },
    {
      // What lets Lyzard open a pull request as the person who asked for it (src/auth/grants.store.ts).
      name: '0005_user_grants',
      sql: `
        CREATE TABLE IF NOT EXISTS code_review_grants (
          user_id BIGINT PRIMARY KEY,
          login TEXT NOT NULL,
          token_enc TEXT NOT NULL,
          refresh_enc TEXT,
          expires_at TIMESTAMPTZ,
          refresh_expires_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `,
    },
  ],
};
