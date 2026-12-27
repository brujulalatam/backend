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

/**
 * The client-controlled escrow (v2). The chain is the source of truth for money: these tables only keep what
 * the contracts' events said (`escrow_v2_events`, and `escrow_v2_state`, a projection rebuilt from them), plus
 * what never goes on chain (the job text and the delivered files).
 *
 * escrow_v2_events      every event of the v2 escrow and registry, as the RPC returned it, decoded
 *   event_id TEXT PK (the RPC event id), contract_id, ledger BIGINT, closed_at BIGINT (Unix seconds),
 *   tx_hash, name ('EscrowFunded', ...), task_id ('' for registry events), handle ('' when none),
 *   body TEXT (JSON of the decoded fields)
 * escrow_v2_state       one row per escrow: its status as the events left it
 *   status 'Funded' | 'Submitted' | 'Disputed' | 'Released' | 'Refunded' | 'Resolved';
 *   amount TEXT (i128, base units); deadline, review_window, funded_at, submitted_at, disputed_at, closed_at
 *   BIGINT seconds (0 = not yet); shares, evidence, owed, outcome TEXT (JSON)
 * escrow_v2_jobs        the work asked for an escrow: task_id PK, client, task_text, handles (JSON array),
 *   status ('awaiting_funding', 'running', 'delivered', 'failed'), created_at / updated_at DOUBLE PRECISION
 * escrow_v2_deliveries  what each agent delivered: (task_id, handle) PK, evidence_hash (hex), evidence_json
 *   (the evidence document), deliverable BYTEA (the ZIP), submit_tx, created_at DOUBLE PRECISION
 * chain_cursors         where each event reader stopped: name PK, cursor (RPC paging token), ledger BIGINT
 */
const escrowV2Schema = `
CREATE TABLE IF NOT EXISTS escrow_v2_events (
    event_id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    ledger BIGINT NOT NULL,
    closed_at BIGINT NOT NULL,
    tx_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    handle TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_escrow_v2_events_task ON escrow_v2_events(task_id);
CREATE INDEX IF NOT EXISTS idx_escrow_v2_events_handle ON escrow_v2_events(handle);

CREATE TABLE IF NOT EXISTS escrow_v2_state (
    task_id TEXT PRIMARY KEY,
    client TEXT NOT NULL,
    arbiter TEXT NOT NULL,
    amount TEXT NOT NULL,
    deadline BIGINT NOT NULL,
    review_window BIGINT NOT NULL,
    status TEXT NOT NULL,
    funded_at BIGINT NOT NULL,
    submitted_at BIGINT NOT NULL DEFAULT 0,
    disputed_at BIGINT NOT NULL DEFAULT 0,
    closed_at BIGINT NOT NULL DEFAULT 0,
    shares TEXT NOT NULL,
    evidence TEXT NOT NULL DEFAULT '{}',
    owed TEXT NOT NULL DEFAULT '{}',
    outcome TEXT NOT NULL DEFAULT '{}',
    funded_tx TEXT NOT NULL,
    last_ledger BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_escrow_v2_state_status ON escrow_v2_state(status);
CREATE INDEX IF NOT EXISTS idx_escrow_v2_state_client ON escrow_v2_state(client);

CREATE TABLE IF NOT EXISTS escrow_v2_jobs (
    task_id TEXT PRIMARY KEY,
    client TEXT NOT NULL,
    task_text TEXT NOT NULL,
    handles TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'awaiting_funding',
    created_at DOUBLE PRECISION NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
);

CREATE TABLE IF NOT EXISTS escrow_v2_deliveries (
    task_id TEXT NOT NULL,
    handle TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    deliverable BYTEA NOT NULL,
    submit_tx TEXT NOT NULL DEFAULT '',
    created_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (task_id, handle)
);

CREATE TABLE IF NOT EXISTS chain_cursors (
    name TEXT PRIMARY KEY,
    cursor TEXT NOT NULL,
    ledger BIGINT NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL
);
`;

/**
 * Payments held by Trustless Work: each one is its own contract on Stellar, deployed and funded by the client.
 * The contract is the source of truth for the money; these rows keep what it does not hold (the job text, the
 * delivered files, the deadline and why a dispute was opened).
 *
 * tw_payments           one row per payment
 *   amount TEXT (i128, base units); contract_id '' until the deploy is on the ledger;
 *   status 'draft' | 'deployed' | 'funded' | 'delivered' | 'approved' | 'released' | 'disputed' | 'resolved',
 *   as last read from the contract; work 'waiting' | 'running' | 'delivered' | 'failed' (the agent's run);
 *   dispute_kind '' | 'quality' | 'agent_failed' | 'deadline' | 'review_elapsed';
 *   client_amount TEXT, what a resolution assigned to the client before Trustless Work's fee ('' until then);
 *   every *_at and deadline BIGINT Unix seconds (0 = not yet)
 * tw_payment_txs        every transaction this API prepared for a payment: hash PK, step, signer,
 *   status 'built' | 'success' | 'failed', created_at in fractional seconds, which orders the steps.
 *   Only these are ever sent to Trustless Work.
 */
const trustlessWorkSchema = `
CREATE TABLE IF NOT EXISTS tw_payments (
    id TEXT PRIMARY KEY,
    client TEXT NOT NULL,
    handle TEXT NOT NULL,
    task_text TEXT NOT NULL,
    amount TEXT NOT NULL,
    service_provider TEXT NOT NULL,
    receiver TEXT NOT NULL,
    resolver TEXT NOT NULL,
    platform TEXT NOT NULL,
    delivery_seconds BIGINT NOT NULL,
    review_seconds BIGINT NOT NULL,
    contract_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    work TEXT NOT NULL DEFAULT 'waiting',
    output TEXT NOT NULL DEFAULT '',
    evidence_hash TEXT NOT NULL DEFAULT '',
    evidence_json TEXT NOT NULL DEFAULT '',
    deliverable BYTEA,
    dispute_kind TEXT NOT NULL DEFAULT '',
    dispute_reason TEXT NOT NULL DEFAULT '',
    resolution_note TEXT NOT NULL DEFAULT '',
    resolved_by TEXT NOT NULL DEFAULT '',
    client_amount TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    funded_at BIGINT NOT NULL DEFAULT 0,
    deadline BIGINT NOT NULL DEFAULT 0,
    delivered_at BIGINT NOT NULL DEFAULT 0,
    disputed_at BIGINT NOT NULL DEFAULT 0,
    closed_at BIGINT NOT NULL DEFAULT 0,
    checked_at BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tw_payments_client ON tw_payments(client);
CREATE INDEX IF NOT EXISTS idx_tw_payments_status ON tw_payments(status);

CREATE TABLE IF NOT EXISTS tw_payment_txs (
    hash TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL,
    step TEXT NOT NULL,
    signer TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'built',
    created_at DOUBLE PRECISION NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tw_payment_txs_payment ON tw_payment_txs(payment_id);
`;

export const marketplaceMigrations: MigrationSet = {
  module: 'marketplace',
  migrations: [
    { name: '0001_initial_schema', sql: initialSchema },
    { name: '0002_escrow_v2', sql: escrowV2Schema },
    { name: '0003_trustless_work', sql: trustlessWorkSchema },
  ],
};

/** Each statement on its own, for test databases that do not take multi-statement queries. */
export function marketplaceSchemaStatements(): string[] {
  return [initialSchema, escrowV2Schema, trustlessWorkSchema]
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
}
