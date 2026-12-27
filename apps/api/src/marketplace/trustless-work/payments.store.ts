import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { PageWindow } from '@brujula/http';
import type { Pool } from 'pg';
import type { StoredPage } from '@/marketplace/store/stored-page';
import type { ChainStatus } from '@/marketplace/trustless-work/escrow-state';

export type PaymentStatus = 'draft' | ChainStatus;
export type WorkStatus = 'waiting' | 'running' | 'delivered' | 'failed';
/** `quality` is the client's and a person decides it. The rest are opened and resolved by the server. */
export type DisputeKind = 'quality' | 'agent_failed' | 'deadline' | 'review_elapsed';
export type PaymentStep = 'deploy' | 'fund' | 'deliver' | 'approve' | 'release' | 'dispute' | 'resolve';

/** Storage of the payments held by Trustless Work (see `0003_trustless_work` in migrations.ts). */
export interface Payment {
  id: string;
  client: string;
  handle: string;
  task_text: string;
  amount: string;
  service_provider: string;
  receiver: string;
  resolver: string;
  platform: string;
  delivery_seconds: number;
  review_seconds: number;
  contract_id: string;
  status: PaymentStatus;
  work: WorkStatus;
  output: string;
  evidence_hash: string;
  evidence_json: string;
  dispute_kind: DisputeKind | '';
  dispute_reason: string;
  resolution_note: string;
  resolved_by: string;
  client_amount: string;
  created_at: number;
  funded_at: number;
  deadline: number;
  delivered_at: number;
  disputed_at: number;
  closed_at: number;
  checked_at: number;
}

export type NewPayment = Pick<
  Payment,
  | 'id'
  | 'client'
  | 'handle'
  | 'task_text'
  | 'amount'
  | 'service_provider'
  | 'receiver'
  | 'resolver'
  | 'platform'
  | 'delivery_seconds'
  | 'review_seconds'
  | 'created_at'
>;

export interface PaymentTx {
  hash: string;
  payment_id: string;
  step: PaymentStep;
  signer: string;
  status: 'built' | 'success' | 'failed';
  created_at: number;
}

/** What may change after a payment is created. */
const UPDATABLE = [
  'contract_id',
  'status',
  'work',
  'output',
  'evidence_hash',
  'evidence_json',
  'dispute_kind',
  'dispute_reason',
  'resolution_note',
  'resolved_by',
  'client_amount',
  'funded_at',
  'deadline',
  'delivered_at',
  'disputed_at',
  'closed_at',
  'checked_at',
] as const;
export type PaymentPatch = Partial<Pick<Payment, (typeof UPDATABLE)[number]>>;

/** Everything but the ZIP, which only its download needs. */
const COLUMNS = [
  'id',
  'client',
  'handle',
  'task_text',
  'amount',
  'service_provider',
  'receiver',
  'resolver',
  'platform',
  'delivery_seconds',
  'review_seconds',
  'created_at',
  ...UPDATABLE,
].join(', ');

const NUMBERS = [
  'delivery_seconds',
  'review_seconds',
  'created_at',
  'funded_at',
  'deadline',
  'delivered_at',
  'disputed_at',
  'closed_at',
  'checked_at',
] as const;

/** Postgres returns BIGINT as text. */
function payment(row: Record<string, unknown>): Payment {
  const out = { ...row };
  for (const column of NUMBERS) out[column] = Number(row[column]);
  return out as unknown as Payment;
}

@Injectable()
export class PaymentsStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async create(row: NewPayment): Promise<Payment> {
    const columns = Object.keys(row) as (keyof NewPayment)[];
    await this.pool.query(
      `INSERT INTO tw_payments (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
      columns.map((column) => row[column]),
    );
    return (await this.get(row.id))!;
  }

  async get(id: string): Promise<Payment | null> {
    const result = await this.pool.query(`SELECT ${COLUMNS} FROM tw_payments WHERE id = $1`, [id]);
    return result.rows[0] ? payment(result.rows[0]) : null;
  }

  /** The payments of a wallet, newest first. */
  listForClient(client: string, { status, ...window }: PageWindow & { status?: PaymentStatus }): Promise<StoredPage<Payment>> {
    const where = status ? 'client = $1 AND status = $2' : 'client = $1';
    return this.page(where, status ? [client, status] : [client], 'created_at DESC, id', window);
  }

  /** Disputes a person decides: the open ones oldest first, or the decided ones newest first. */
  listDisputes(open: boolean, window: PageWindow): Promise<StoredPage<Payment>> {
    const [status, order] = open ? ['disputed', 'disputed_at, id'] : ['resolved', 'closed_at DESC, id'];
    return this.page("status = $1 AND dispute_kind = 'quality'", [status], order, window);
  }

  private async page(where: string, params: unknown[], order: string, { limit, offset }: PageWindow): Promise<StoredPage<Payment>> {
    const count = await this.pool.query(`SELECT count(*) AS total FROM tw_payments WHERE ${where}`, params);
    const result = await this.pool.query(
      `SELECT ${COLUMNS} FROM tw_payments WHERE ${where} ORDER BY ${order} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { items: result.rows.map(payment), total: Number(count.rows[0].total) };
  }

  /**
   * Payments the keeper has to look at, the ones it has not read for longest first. A delivery waits for its client
   * for as long as they take: it is only the keeper's when `paysAfterReview`, or it would hold up the refunds.
   */
  async dueForKeeper(deployedSince: number, limit: number, paysAfterReview: boolean): Promise<Payment[]> {
    const result = await this.pool.query(
      `SELECT ${COLUMNS} FROM tw_payments
       WHERE status = 'funded'
          OR (status IN ('delivered', 'approved') AND $3)
          OR (status = 'disputed' AND dispute_kind <> 'quality')
          OR (status = 'deployed' AND created_at > $1)
       ORDER BY checked_at LIMIT $2`,
      [deployedSince, limit, paysAfterReview],
    );
    return result.rows.map(payment);
  }

  async update(id: string, patch: PaymentPatch): Promise<Payment> {
    const columns = UPDATABLE.filter((column) => patch[column] !== undefined);
    if (columns.length) {
      await this.pool.query(
        `UPDATE tw_payments SET ${columns.map((column, i) => `${column} = $${i + 2}`).join(', ')} WHERE id = $1`,
        [id, ...columns.map((column) => patch[column])],
      );
    }
    return (await this.get(id))!;
  }

  /** True for exactly one caller: an agent runs once per payment. */
  async startWork(id: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE tw_payments SET work = 'running' WHERE id = $1 AND work = 'waiting'", [id]);
    return (result.rowCount ?? 0) > 0;
  }

  async saveDeliverable(id: string, zip: Buffer): Promise<void> {
    await this.pool.query('UPDATE tw_payments SET deliverable = $2 WHERE id = $1', [id, zip]);
  }

  async deliverable(id: string): Promise<Buffer | null> {
    const result = await this.pool.query('SELECT deliverable FROM tw_payments WHERE id = $1', [id]);
    const zip = result.rows[0]?.deliverable as Buffer | null | undefined;
    return zip ? Buffer.from(zip) : null;
  }

  async addTx(tx: Omit<PaymentTx, 'status'>): Promise<void> {
    await this.pool.query(
      `INSERT INTO tw_payment_txs (hash, payment_id, step, signer, created_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (hash) DO NOTHING`,
      [tx.hash, tx.payment_id, tx.step, tx.signer, tx.created_at],
    );
  }

  async markTx(hash: string, status: 'success' | 'failed'): Promise<void> {
    await this.pool.query('UPDATE tw_payment_txs SET status = $2 WHERE hash = $1', [hash, status]);
  }

  /** Newest first. */
  async txs(paymentId: string): Promise<PaymentTx[]> {
    const result = await this.pool.query(
      'SELECT hash, payment_id, step, signer, status, created_at FROM tw_payment_txs WHERE payment_id = $1 ORDER BY created_at DESC',
      [paymentId],
    );
    return result.rows as PaymentTx[];
  }
}
