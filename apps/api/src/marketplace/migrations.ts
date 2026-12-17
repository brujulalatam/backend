import type { MigrationSet } from '@brujula/database';

/**
 * Marketplace schema, identical to what the Python service created on the
 * production `agentbrujula-postgres` volume (`research_agent.task_store`
 * `_SCHEMA_PG` + `_REQUIRED_TASK_COLUMNS_PG`), checked against a schema-only
 * `pg_dump` of production: same tables, column order, types, defaults,
 * primary keys (`<table>_pkey`) and indexes.
 *
 * Every statement is `IF NOT EXISTS`, so on the existing volume this is a
 * no-op that only gets recorded in `schema_migrations`; on an empty database
 * it creates the same tables, columns and types. The `ALTER TABLE ... ADD
 * COLUMN IF NOT EXISTS` lines bring volumes that predate the refund columns
 * up to date, as the Python `_ensure_columns` did.
 *
 * The Hebbian tables are NOT created here. The Python service created them
 * lazily, the first time the knowledge store was opened
 * (`GraphPersistence.__init__`), and production has none; the port does the
 * same in `hebbian/persistence.ts` (`GraphPersistence.ensureTables`).
 *
 * Tables
 * ------
 * tasks            one row per hire / payment-linked task
 *   task_id TEXT PK, wallet_address TEXT NOT NULL DEFAULT '' (owner; '' = unbound),
 *   agent_handle TEXT, task_text TEXT, escrow_tx TEXT (64-hex tx hash once funds are locked),
 *   deadline_unix BIGINT (seconds; 0 = none), status TEXT ('pending', 'running', 'complete',
 *   'failed', 'refunded', 'settled', 'refund_failed', 'escrow_entry_unreadable'),
 *   result_json TEXT (JSON object of everything that is not a column: output, called_tools,
 *   evidence, settlement, team plan...), created_at DOUBLE PRECISION (Unix seconds),
 *   settled/refunded INTEGER 0|1, refund_attempted_at DOUBLE PRECISION, refund_attempts INTEGER,
 *   refund_tx_hash TEXT, refund_last_error TEXT, refund_reason TEXT,
 *   refund_hold INTEGER 0|1 (may be NULL on rows that predate the column: read as "not held"),
 *   refund_hold_reason TEXT
 * nonces           replay protection: nonce TEXT PK, seen_at DOUBLE PRECISION
 * mint_history     test-USDC mint cooldown: public_key TEXT PK, last_mint_at DOUBLE PRECISION
 * accounts         profiles: wallet_address TEXT PK, display_name, email, role ('client'),
 *                  created_at / updated_at DOUBLE PRECISION
 * hebbian_nodes / hebbian_edges / hebbian_metadata  created lazily, see above
 */
const initialSchema = `
CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    wallet_address TEXT NOT NULL DEFAULT '',
    agent_handle TEXT DEFAULT '',
    task_text TEXT DEFAULT '',
    escrow_tx TEXT DEFAULT '',
    deadline_unix BIGINT DEFAULT 0,
    status TEXT DEFAULT 'pending',
    result_json TEXT DEFAULT '',
    created_at DOUBLE PRECISION NOT NULL,
    settled INTEGER DEFAULT 0,
    refunded INTEGER DEFAULT 0,
    refund_attempted_at DOUBLE PRECISION DEFAULT 0,
    refund_attempts INTEGER DEFAULT 0,
    refund_tx_hash TEXT DEFAULT '',
    refund_last_error TEXT DEFAULT '',
    refund_reason TEXT DEFAULT '',
    refund_hold INTEGER DEFAULT 0,
    refund_hold_reason TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_tasks_wallet ON tasks(wallet_address);
CREATE INDEX IF NOT EXISTS idx_tasks_deadline ON tasks(deadline_unix);

CREATE TABLE IF NOT EXISTS nonces (
    nonce TEXT PRIMARY KEY,
    seen_at DOUBLE PRECISION NOT NULL
);

CREATE TABLE IF NOT EXISTS mint_history (
    public_key TEXT PRIMARY KEY,
    last_mint_at DOUBLE PRECISION NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
    wallet_address TEXT PRIMARY KEY,
    display_name TEXT DEFAULT '',
    email TEXT DEFAULT '',
    role TEXT DEFAULT 'client',
    created_at DOUBLE PRECISION NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
);

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS refund_attempted_at DOUBLE PRECISION DEFAULT 0;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS refund_attempts INTEGER DEFAULT 0;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS refund_tx_hash TEXT DEFAULT '';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS refund_last_error TEXT DEFAULT '';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS refund_reason TEXT DEFAULT '';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS refund_hold INTEGER DEFAULT 0;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS refund_hold_reason TEXT DEFAULT '';
`;

export const marketplaceMigrations: MigrationSet = {
  module: 'marketplace',
  migrations: [{ name: '0001_initial_schema', sql: initialSchema }],
};

/** Each statement on its own, for test databases that do not take multi-statement queries. */
export function marketplaceSchemaStatements(): string[] {
  return initialSchema
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
}
