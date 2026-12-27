import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import { attempt, type PageWindow } from '@brujula/http';
import type { Pool } from 'pg';
import { nowSeconds } from '@/marketplace/common/py';
import type { StoredPage } from '@/marketplace/store/stored-page';

/**
 * Storage for the client-controlled escrow (see `0002_escrow_v2` in migrations.ts): decoded contract events, the
 * escrow projection rebuilt from them, the job text and the deliveries. Money state is never written here from
 * anything but a contract event.
 */
export type EscrowStatus = 'Funded' | 'Submitted' | 'Disputed' | 'Released' | 'Refunded' | 'Resolved';

export const OPEN_STATUSES: EscrowStatus[] = ['Funded', 'Submitted', 'Disputed'];

export interface StoredEvent {
  event_id: string;
  contract_id: string;
  ledger: number;
  closed_at: number;
  tx_hash: string;
  name: string;
  task_id: string;
  handle: string;
  body: Record<string, unknown>;
}

export interface EscrowState {
  task_id: string;
  client: string;
  arbiter: string;
  amount: string;
  deadline: number;
  review_window: number;
  status: EscrowStatus;
  funded_at: number;
  submitted_at: number;
  disputed_at: number;
  closed_at: number;
  shares: { handle: string; amount: string }[];
  /** handle → evidence hash (hex) */
  evidence: Record<string, string>;
  /** recipient → amount still owed after a failed transfer */
  owed: Record<string, string>;
  /** The closing event's fields, when closed. */
  outcome: Record<string, unknown>;
  funded_tx: string;
  last_ledger: number;
}

export interface Job {
  task_id: string;
  client: string;
  task_text: string;
  handles: string[];
  status: 'awaiting_funding' | 'running' | 'delivered' | 'failed';
  created_at: number;
  updated_at: number;
}

export interface Delivery {
  task_id: string;
  handle: string;
  evidence_hash: string;
  evidence_json: string;
  deliverable: Buffer;
  submit_tx: string;
  created_at: number;
}

const NUMERIC = ['ledger', 'closed_at', 'deadline', 'review_window', 'funded_at', 'submitted_at', 'disputed_at', 'closed_at', 'last_ledger'];

function numbers<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const key of NUMERIC) {
    if (typeof out[key] === 'string' && /^-?\d+$/.test(out[key] as string)) out[key] = Number(out[key]);
  }
  return out as T;
}

function parseJson<T>(text: unknown, fallback: T): T {
  return typeof text === 'string' && text ? (attempt(() => JSON.parse(text) as T) ?? fallback) : fallback;
}

function stateFromRow(row: Record<string, unknown>): EscrowState {
  const r = numbers(row);
  return {
    ...(r as unknown as EscrowState),
    shares: parseJson(r.shares, []),
    evidence: parseJson(r.evidence, {}),
    owed: parseJson(r.owed, {}),
    outcome: parseJson(r.outcome, {}),
  };
}

@Injectable()
export class EscrowV2Store {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // --- events ------------------------------------------------------------------------------------------------

  /** Insert an event; false when it was already stored (the indexer may read a ledger twice). */
  async insertEvent(event: StoredEvent): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO escrow_v2_events (event_id, contract_id, ledger, closed_at, tx_hash, name, task_id, handle, body)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (event_id) DO NOTHING`,
      [
        event.event_id,
        event.contract_id,
        event.ledger,
        event.closed_at,
        event.tx_hash,
        event.name,
        event.task_id,
        event.handle,
        JSON.stringify(event.body),
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async eventsForTask(taskId: string): Promise<StoredEvent[]> {
    const result = await this.pool.query(
      'SELECT * FROM escrow_v2_events WHERE task_id = $1 ORDER BY ledger, event_id',
      [taskId],
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      ...(numbers(row) as unknown as StoredEvent),
      body: parseJson(row.body, {}),
    }));
  }

  async eventsForHandle(handle: string, limit: number): Promise<StoredEvent[]> {
    const result = await this.pool.query(
      'SELECT * FROM escrow_v2_events WHERE handle = $1 ORDER BY ledger DESC, event_id DESC LIMIT $2',
      [handle, limit],
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      ...(numbers(row) as unknown as StoredEvent),
      body: parseJson(row.body, {}),
    }));
  }

  // --- projection --------------------------------------------------------------------------------------------

  async getState(taskId: string): Promise<EscrowState | null> {
    const result = await this.pool.query('SELECT * FROM escrow_v2_state WHERE task_id = $1', [taskId]);
    return result.rows[0] ? stateFromRow(result.rows[0] as Record<string, unknown>) : null;
  }

  async saveState(state: EscrowState): Promise<void> {
    const values = [
      state.task_id,
      state.client,
      state.arbiter,
      state.amount,
      state.deadline,
      state.review_window,
      state.status,
      state.funded_at,
      state.submitted_at,
      state.disputed_at,
      state.closed_at,
      JSON.stringify(state.shares),
      JSON.stringify(state.evidence),
      JSON.stringify(state.owed),
      JSON.stringify(state.outcome),
      state.funded_tx,
      state.last_ledger,
    ];
    await this.pool.query(
      `INSERT INTO escrow_v2_state (task_id, client, arbiter, amount, deadline, review_window, status, funded_at,
         submitted_at, disputed_at, closed_at, shares, evidence, owed, outcome, funded_tx, last_ledger)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (task_id) DO UPDATE SET status = $7, submitted_at = $9, disputed_at = $10, closed_at = $11,
         evidence = $13, owed = $14, outcome = $15, last_ledger = $17`,
      values,
    );
  }

  async listStates(options: PageWindow & { client?: string; status?: string }): Promise<StoredPage<EscrowState>> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (options.client) {
      params.push(options.client);
      where.push(`client = $${params.length}`);
    }
    if (options.status) {
      params.push(options.status);
      where.push(`status = $${params.length}`);
    }
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const count = await this.pool.query(`SELECT count(*) AS total FROM escrow_v2_state ${filter}`, params);
    const result = await this.pool.query(
      `SELECT * FROM escrow_v2_state ${filter}
       ORDER BY funded_at DESC, task_id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, options.limit, options.offset],
    );
    const items = result.rows.map((row: Record<string, unknown>) => stateFromRow(row));
    return { items, total: Number(count.rows[0].total) };
  }

  /** Escrows a time-out may close: funded past the deadline, delivered past the review window, disputed long. */
  async dueForKeeper(now: number, arbitrationTimeout: number, limit: number): Promise<EscrowState[]> {
    const result = await this.pool.query(
      `SELECT * FROM escrow_v2_state
        WHERE (status = 'Funded' AND deadline < $1)
           OR (status = 'Submitted' AND submitted_at + review_window <= $1)
           OR (status = 'Disputed' AND disputed_at + $2 <= $1)
        ORDER BY funded_at LIMIT $3`,
      [now, arbitrationTimeout, limit],
    );
    return result.rows.map((row: Record<string, unknown>) => stateFromRow(row));
  }

  async openStates(limit: number): Promise<EscrowState[]> {
    const result = await this.pool.query(
      `SELECT * FROM escrow_v2_state WHERE status IN ('Funded', 'Submitted', 'Disputed') ORDER BY funded_at LIMIT $1`,
      [limit],
    );
    return result.rows.map((row: Record<string, unknown>) => stateFromRow(row));
  }

  /** Closed escrows that still owe someone after a failed transfer. */
  async withDebts(limit: number): Promise<EscrowState[]> {
    const result = await this.pool.query(
      `SELECT * FROM escrow_v2_state WHERE owed <> '{}' ORDER BY funded_at LIMIT $1`,
      [limit],
    );
    return result.rows.map((row: Record<string, unknown>) => stateFromRow(row));
  }

  // --- cursors -----------------------------------------------------------------------------------------------

  async getCursor(name: string): Promise<{ cursor: string; ledger: number } | null> {
    const result = await this.pool.query('SELECT cursor, ledger FROM chain_cursors WHERE name = $1', [name]);
    const row = result.rows[0] as { cursor: string; ledger: string | number } | undefined;
    return row ? { cursor: row.cursor, ledger: Number(row.ledger) } : null;
  }

  async setCursor(name: string, cursor: string, ledger: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO chain_cursors (name, cursor, ledger, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE SET cursor = $2, ledger = $3, updated_at = $4`,
      [name, cursor, ledger, nowSeconds()],
    );
  }

  // --- jobs and deliveries -----------------------------------------------------------------------------------

  async saveJob(job: Omit<Job, 'created_at' | 'updated_at' | 'status'>): Promise<boolean> {
    const now = nowSeconds();
    const result = await this.pool.query(
      `INSERT INTO escrow_v2_jobs (task_id, client, task_text, handles, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'awaiting_funding', $5, $5) ON CONFLICT (task_id) DO NOTHING`,
      [job.task_id, job.client, job.task_text, JSON.stringify(job.handles), now],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getJob(taskId: string): Promise<Job | null> {
    const result = await this.pool.query('SELECT * FROM escrow_v2_jobs WHERE task_id = $1', [taskId]);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return { ...(row as unknown as Job), handles: parseJson(row.handles, []) };
  }

  /** Move a job to `status`, only from one of `from`; false when it was in another status. */
  async moveJob(taskId: string, from: Job['status'][], status: Job['status']): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE escrow_v2_jobs SET status = $1, updated_at = $2 WHERE task_id = $3 AND status = ANY($4)`,
      [status, nowSeconds(), taskId, from],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async saveDelivery(delivery: Omit<Delivery, 'created_at'>): Promise<void> {
    await this.pool.query(
      `INSERT INTO escrow_v2_deliveries (task_id, handle, evidence_hash, evidence_json, deliverable, submit_tx, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (task_id, handle) DO UPDATE SET evidence_hash = $3, evidence_json = $4, deliverable = $5, submit_tx = $6`,
      [
        delivery.task_id,
        delivery.handle,
        delivery.evidence_hash,
        delivery.evidence_json,
        delivery.deliverable,
        delivery.submit_tx,
        nowSeconds(),
      ],
    );
  }

  async getDelivery(taskId: string, handle: string): Promise<Delivery | null> {
    const result = await this.pool.query('SELECT * FROM escrow_v2_deliveries WHERE task_id = $1 AND handle = $2', [
      taskId,
      handle,
    ]);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return { ...(row as unknown as Delivery), deliverable: Buffer.from(row.deliverable as Buffer) };
  }

  async deliveriesForTask(taskId: string): Promise<Omit<Delivery, 'deliverable'>[]> {
    const result = await this.pool.query(
      `SELECT task_id, handle, evidence_hash, evidence_json, submit_tx, created_at
         FROM escrow_v2_deliveries WHERE task_id = $1 ORDER BY handle`,
      [taskId],
    );
    return result.rows as Omit<Delivery, 'deliverable'>[];
  }
}
