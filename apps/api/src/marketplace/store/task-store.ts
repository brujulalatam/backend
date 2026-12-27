import { Inject, Injectable } from '@nestjs/common';
import { inTransaction, PG_POOL } from '@brujula/database';
import type { PageWindow } from '@brujula/http';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { SESSION_CLAIM_PREFIXES, SESSION_CLAIM_TTL_SECONDS } from '@/marketplace/auth/session-tokens';
import { nowSeconds, ValueError } from '@/marketplace/common/py';
import type { StoredPage } from '@/marketplace/store/stored-page';

/**
 * Task, nonce, mint-cooldown and profile storage on PostgreSQL.
 *
 * A port of `research_agent.task_store.TaskStore` (its PostgreSQL branch):
 * same tables, same SQL, same semantics. Rows written by the Python service
 * read back unchanged. Notes on the port:
 *
 * - `INSERT` without `ON CONFLICT` gets `ON CONFLICT DO NOTHING`, as the
 *   Python `_execute` rewrote it, so creating an existing task is a no-op.
 * - `deadline_unix` is BIGINT; node-postgres returns it as a string, so rows
 *   are normalised back to numbers.
 * - Booleans written to the INTEGER flag columns are stored as 0/1.
 */
export type TaskRow = Record<string, unknown> & {
  task_id: string;
  wallet_address: string;
  agent_handle: string | null;
  task_text: string | null;
  escrow_tx: string | null;
  deadline_unix: number;
  status: string | null;
  result_json: string | null;
  created_at: number;
  settled: number;
  refunded: number;
};

const UPDATABLE = new Set([
  'status',
  'result_json',
  'settled',
  'refunded',
  'escrow_tx',
  'agent_handle',
  'deadline_unix',
  'refund_attempts',
  'refund_tx_hash',
  'refund_last_error',
  'refund_reason',
  'refund_hold',
  'refund_hold_reason',
]);

const INTEGER_FLAGS = new Set(['settled', 'refunded', 'refund_hold']);

/** True for a row the sweeper may act on. NULL (pre-migration rows) reads as "not held". */
export const NOT_HELD_SQL = 'COALESCE(refund_hold, 0) = 0';

/** An escrow was locked (64-hex tx hash) and neither settled nor refunded. */
export const FINANCIALLY_OPEN_SQL =
  "COALESCE(escrow_tx, '') <> '' AND length(escrow_tx) = 64 AND settled = 0 AND refunded = 0";

/** Marked refunded without a refund transaction hash to show for it. */
export const UNPROVEN_REFUND_SQL =
  "length(COALESCE(escrow_tx, '')) = 64 AND refunded = 1 AND length(COALESCE(refund_tx_hash, '')) <> 64";

/** Rows housekeeping must never delete, however old. */
export const PRESERVE_SQL =
  `(${FINANCIALLY_OPEN_SQL}) OR (${UNPROVEN_REFUND_SQL})` +
  " OR COALESCE(status, '') = 'escrow_entry_unreadable' OR COALESCE(refund_hold, 0) = 1";

function normaliseRow<T extends QueryResultRow>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const key of ['deadline_unix', 'n']) {
    if (typeof out[key] === 'string' && /^-?\d+$/.test(out[key] as string)) out[key] = Number(out[key]);
  }
  return out as T;
}

/** `?` placeholders (the Python SQL) to `$n`. */
function numbered(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

export interface NewTask {
  taskId: string;
  walletAddress?: string;
  agentHandle?: string;
  taskText?: string;
  escrowTx?: string;
  deadlineUnix?: number;
  status?: string;
}

/**
 * Prefixes of claims in `nonces` that must outlive the 5-minute cleanup: a
 * verified x402 payment and an escrow consumed by a paid call stay used for
 * good. Plain nonces (wallet-auth challenges) expire with their challenge.
 */
export const PERMANENT_CLAIM_PREFIXES = ['x402-payment:', 'escrow-task:'] as const;

@Injectable()
export class TaskStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  private async execute(sql: string, params: unknown[] = [], client?: PoolClient): Promise<number> {
    let text = sql.replace('INSERT OR IGNORE', 'INSERT');
    if (text.includes('INSERT') && !text.includes('ON CONFLICT')) text += ' ON CONFLICT DO NOTHING';
    const result = await (client ?? this.pool).query(numbered(text), params);
    return result.rowCount ?? 0;
  }

  private async fetchOne<T extends QueryResultRow = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T | null> {
    const result = await this.pool.query<T>(numbered(sql), params);
    const row = result.rows[0];
    return row ? normaliseRow(row) : null;
  }

  private async fetchAll<T extends QueryResultRow = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
    client?: PoolClient,
  ): Promise<T[]> {
    const result = await (client ?? this.pool).query<T>(numbered(sql), params);
    return result.rows.map((row) => normaliseRow(row));
  }

  async createTask(input: NewTask): Promise<TaskRow | null> {
    await this.insertTask(input);
    return this.getTask(input.taskId);
  }

  /**
   * Insert a task only when its id is free. Returns false, and changes
   * nothing, when a task with that id already exists (whoever owns it).
   */
  async insertTask(input: NewTask): Promise<boolean> {
    const count = await this.execute(
      `INSERT INTO tasks (task_id, wallet_address, agent_handle, task_text,
         escrow_tx, deadline_unix, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.taskId,
        input.walletAddress ?? '',
        input.agentHandle ?? '',
        input.taskText ?? '',
        input.escrowTx ?? '',
        Math.trunc(input.deadlineUnix ?? 0),
        input.status ?? 'pending',
        nowSeconds(),
      ],
    );
    return count > 0;
  }

  async getTask(taskId: string, walletAddress?: string | null): Promise<TaskRow | null> {
    if (walletAddress) {
      return this.fetchOne<TaskRow>('SELECT * FROM tasks WHERE task_id = ? AND wallet_address = ?', [
        taskId,
        walletAddress,
      ]);
    }
    return this.fetchOne<TaskRow>('SELECT * FROM tasks WHERE task_id = ?', [taskId]);
  }

  async updateTask(taskId: string, fields: Record<string, unknown>): Promise<void> {
    const updates = Object.entries(fields).filter(([key]) => UPDATABLE.has(key));
    if (!updates.length) return;
    const setClause = updates.map(([key]) => `${key} = ?`).join(', ');
    const values = updates.map(([key, value]) => {
      if (INTEGER_FLAGS.has(key) && typeof value === 'boolean') return value ? 1 : 0;
      if (key === 'deadline_unix' && typeof value === 'number') return Math.trunc(value);
      return value;
    });
    await this.execute(`UPDATE tasks SET ${setClause} WHERE task_id = ?`, [...values, taskId]);
  }

  /**
   * Tasks past their deadline that are not settled, refunded, complete, dead
   * letters, unreadable or held. `refundRetryAfter` backs off tasks whose
   * refund was attempted recently (the sweeper's idempotency guard).
   */
  async listExpired(refundRetryAfter = 0): Promise<TaskRow[]> {
    const now = nowSeconds();
    const cutoff = now - refundRetryAfter;
    // The explicit cast matters: node-postgres sends parameters untyped, so
    // Postgres would type this one as BIGINT (from the column) and reject the
    // fractional timestamp. psycopg2 inlined it as a numeric literal.
    return this.fetchAll<TaskRow>(
      `SELECT * FROM tasks
         WHERE deadline_unix > 0 AND deadline_unix < CAST(? AS DOUBLE PRECISION)
         AND settled = 0 AND refunded = 0
         AND ${NOT_HELD_SQL}
         AND status NOT IN ('complete', 'refunded', 'settled',
                            'refund_failed', 'escrow_entry_unreadable')
         AND refund_attempted_at <= ?`,
      [now, cutoff],
    );
  }

  /** Protect one task's escrow from every automated refund path. Returns false if there is no such task. */
  async holdRefund(taskId: string, reason: string): Promise<boolean> {
    const text = (reason ?? '').trim();
    if (!text) {
      throw new ValueError(
        'a refund hold needs a reason: it is a financial control, and ' +
          'whoever finds it months from now has to be able to read why',
      );
    }
    const count = await this.execute('UPDATE tasks SET refund_hold = 1, refund_hold_reason = ? WHERE task_id = ?', [
      text.slice(0, 500),
      taskId,
    ]);
    return count > 0;
  }

  /** Lift a hold: a separate call with its own reason, because it re-arms an automated payment. */
  async releaseRefundHold(taskId: string, reason: string): Promise<boolean> {
    const text = (reason ?? '').trim();
    if (!text) throw new ValueError('releasing a refund hold re-arms an automated payment: say why');
    const count = await this.execute('UPDATE tasks SET refund_hold = 0, refund_hold_reason = ? WHERE task_id = ?', [
      `released: ${text}`.slice(0, 500),
      taskId,
    ]);
    return count > 0;
  }

  async isRefundHeld(taskId: string): Promise<boolean> {
    const row = await this.fetchOne<{ refund_hold: number | null }>('SELECT refund_hold FROM tasks WHERE task_id = ?', [
      taskId,
    ]);
    return Boolean(row && row.refund_hold);
  }

  async listRefundHolds(): Promise<Record<string, unknown>[]> {
    return this.fetchAll(
      `SELECT task_id, escrow_tx, refund_hold_reason, status, settled,
              refunded, deadline_unix, created_at
         FROM tasks
         WHERE NOT (${NOT_HELD_SQL})
         ORDER BY created_at DESC`,
    );
  }

  /** Tasks that locked money, newest first. */
  async listWithEscrow({ limit, offset }: PageWindow): Promise<StoredPage<Record<string, unknown>>> {
    const locked = 'escrow_tx IS NOT NULL AND length(escrow_tx) = 64';
    const count = await this.fetchOne<{ total: number }>(`SELECT count(*) AS total FROM tasks WHERE ${locked}`);
    const items = await this.fetchAll(
      `SELECT task_id, agent_handle, escrow_tx, deadline_unix, status,
              settled, refunded, created_at, refund_tx_hash
         FROM tasks
         WHERE ${locked}
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
      [limit, offset],
    );
    return { items, total: Number(count?.total ?? 0) };
  }

  /** True for whoever starts it: an agent does not run again for a job that is running or done. */
  async startTask(taskId: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE tasks SET status = 'running' WHERE task_id = $1 AND status IN ('pending', 'failed')", [taskId]);
    return (result.rowCount ?? 0) > 0;
  }

  /** Stamp the attempt so a crash mid-refund is not retried inside the retry window. */
  async markRefundAttempted(taskId: string): Promise<void> {
    await this.execute('UPDATE tasks SET refund_attempted_at = ? WHERE task_id = ?', [nowSeconds(), taskId]);
  }

  /**
   * Delete old tasks, except any that may still have money on the chain
   * (`PRESERVE_SQL`). Returns how many were deleted and how many old rows
   * were kept because they are still financially open.
   */
  async cleanup(maxAgeSeconds = 86400): Promise<{ deleted: number; preserved_open: number }> {
    const cutoff = nowSeconds() - maxAgeSeconds;
    return inTransaction(this.pool, async (client) => {
      const [kept] = await this.fetchAll<{ n: number }>(
        `SELECT count(*) AS n FROM tasks
           WHERE created_at < ?
             AND (${PRESERVE_SQL})`,
        [cutoff],
        client,
      );
      const deleted = await this.execute(
        `DELETE FROM tasks
           WHERE created_at < ?
             AND NOT (${PRESERVE_SQL})`,
        [cutoff],
        client,
      );
      return { deleted, preserved_open: Number(kept?.n ?? 0) };
    });
  }

  /** Tasks that may still have funds in the contract: the reconciliation queue. */
  async listFinanciallyOpen(olderThanSeconds = 0): Promise<TaskRow[]> {
    const cutoff = nowSeconds() - olderThanSeconds;
    return this.fetchAll<TaskRow>(
      `SELECT * FROM tasks
         WHERE created_at < ?
           AND (${PRESERVE_SQL})
         ORDER BY created_at`,
      [cutoff],
    );
  }

  /** Atomically claim a nonce: true if it was fresh, false on replay. */
  async claimNonce(nonce: string): Promise<boolean> {
    const count = await this.execute('INSERT OR IGNORE INTO nonces (nonce, seen_at) VALUES (?, ?)', [
      nonce,
      nowSeconds(),
    ]);
    return count > 0;
  }

  /** Deprecated: use `claimNonce` for an atomic check-and-claim. */
  async checkNonce(nonce: string): Promise<boolean> {
    const row = await this.fetchOne('SELECT 1 AS one FROM nonces WHERE nonce = ?', [nonce]);
    return row === null;
  }

  /** Deprecated: use `claimNonce` for an atomic check-and-claim. */
  async recordNonce(nonce: string): Promise<void> {
    await this.execute('INSERT OR IGNORE INTO nonces (nonce, seen_at) VALUES (?, ?)', [nonce, nowSeconds()]);
  }

  /** When a nonce was claimed (seconds since the epoch), or null when it never was. */
  async nonceSeenAt(nonce: string): Promise<number | null> {
    const row = await this.fetchOne('SELECT seen_at FROM nonces WHERE nonce = ?', [nonce]);
    return row ? Number(row.seen_at) : null;
  }

  /**
   * Delete nonces older than `ttl` seconds. Returns how many were deleted. Permanent claims stay, and the
   * session claims (used refresh tokens, revoked sessions) stay `SESSION_CLAIM_TTL_SECONDS`, longer than
   * any refresh token lives.
   */
  async cleanupNonces(ttl = 300): Promise<number> {
    const keep = PERMANENT_CLAIM_PREFIXES.map(() => ' AND nonce NOT LIKE ?').join('');
    const session = SESSION_CLAIM_PREFIXES.map(() => ' AND NOT (nonce LIKE ? AND seen_at >= ?)').join('');
    const now = nowSeconds();
    return this.execute(`DELETE FROM nonces WHERE seen_at < ?${keep}${session}`, [
      now - ttl,
      ...PERMANENT_CLAIM_PREFIXES.map((prefix) => `${prefix}%`),
      ...SESSION_CLAIM_PREFIXES.flatMap((prefix) => [`${prefix}%`, now - SESSION_CLAIM_TTL_SECONDS]),
    ]);
  }

  /** Atomically mark an escrow task id as consumed by a paid call. False when it already was. */
  async claimEscrowTask(taskId: string): Promise<boolean> {
    return this.claimNonce(`escrow-task:${taskId}`);
  }

  /** `UPDATE tasks SET wallet_address = ? WHERE task_id = ?` (the link-escrow backfill). */
  async setWalletAddress(taskId: string, walletAddress: string): Promise<void> {
    await this.execute('UPDATE tasks SET wallet_address = ? WHERE task_id = ?', [walletAddress, taskId]);
  }

  async getAccount(walletAddress: string): Promise<Record<string, unknown> | null> {
    return this.fetchOne('SELECT * FROM accounts WHERE wallet_address = ?', [walletAddress]);
  }

  async deleteAccount(walletAddress: string): Promise<void> {
    await this.execute('DELETE FROM accounts WHERE wallet_address = ?', [walletAddress]);
  }

  /** Create or update a profile; `created_at` survives updates. */
  async upsertAccount(
    walletAddress: string,
    displayName = '',
    email = '',
    role = 'client',
  ): Promise<{
    wallet_address: string;
    display_name: string;
    email: string;
    role: string;
    created_at: number;
    updated_at: number;
  }> {
    const now = nowSeconds();
    const existing = await this.fetchOne<{ created_at: number }>(
      'SELECT created_at FROM accounts WHERE wallet_address = ?',
      [walletAddress],
    );
    const created = existing ? Number(existing.created_at) : now;
    await this.execute(
      'INSERT INTO accounts ' +
        '(wallet_address, display_name, email, role, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT (wallet_address) DO UPDATE SET ' +
        'display_name = EXCLUDED.display_name, ' +
        'email = EXCLUDED.email, ' +
        'role = EXCLUDED.role, ' +
        'updated_at = EXCLUDED.updated_at',
      [walletAddress, displayName, email, role, created, now],
    );
    return {
      wallet_address: walletAddress,
      display_name: displayName,
      email,
      role,
      created_at: created,
      updated_at: now,
    };
  }

  async lastMintAt(publicKey: string): Promise<number | null> {
    const row = await this.fetchOne<{ last_mint_at: number }>(
      'SELECT last_mint_at FROM mint_history WHERE public_key = ?',
      [publicKey],
    );
    return row ? Number(row.last_mint_at) : null;
  }

  async recordMint(publicKey: string): Promise<void> {
    await this.execute(
      'INSERT INTO mint_history (public_key, last_mint_at) VALUES (?, ?) ' +
        'ON CONFLICT (public_key) DO UPDATE SET last_mint_at = EXCLUDED.last_mint_at',
      [publicKey, nowSeconds()],
    );
  }
}
