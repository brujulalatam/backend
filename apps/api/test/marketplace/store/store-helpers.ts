import pg, { type Pool } from 'pg';
import { DataType, newDb } from 'pg-mem';
import { marketplaceSchemaStatements } from '@/marketplace/migrations';
import { nowSeconds } from '@/marketplace/common/py';
import type { TaskRow, TaskStore } from '@/marketplace/store/task-store';

/**
 * Shared fixtures for the store, refund and sweeper tests: ports of the
 * `add_task` / `_make_expired_task` helpers and constants the Python tests
 * repeated in each file.
 */

/** A real Stellar transaction hash: 64 hex characters. */
export const REAL_TX = 'e6d6a1a06f1fd7b57d57aa8f1c96a63dae167f256ee2ecba343f2f20b08a7966';
/** The task whose row was contaminated and whose escrow is live. */
export const REAL_TASK_ID = '40f6f3daf4c546fda37c19afbe8bcc5f';
export const REAL_WALLET = 'GCKRS77C3OEUFPE4UEDYPPVS2I7357QNCBUMYTJDLR5PNQNBU2S26RNL';
export const DAY = 86_400;

/** Unix seconds as an integer, Python's `int(time.time())`. */
export function nowInt(): number {
  return Math.trunc(nowSeconds());
}

/** The ids of a list of rows. */
export function ids(rows: { task_id?: unknown }[]): string[] {
  return rows.map((row) => String(row.task_id));
}

/** `UPDATE tasks SET created_at = now - age WHERE task_id = ?` (the tests' `store._execute(...)`). */
export async function ageTask(pool: Pool, taskId: string, ageSeconds: number): Promise<void> {
  await pool.query('UPDATE tasks SET created_at = $1 WHERE task_id = $2', [nowSeconds() - ageSeconds, taskId]);
}

export interface AddTaskOptions {
  escrowTx?: string;
  settled?: number;
  refunded?: number;
  status?: string;
  deadlineOffset?: number;
  ageSeconds?: number;
}

/** Port of `add_task`: a task the sweeper would pick up, unless a field says otherwise. */
export async function addTask(
  store: TaskStore,
  pool: Pool,
  taskId: string,
  { escrowTx = REAL_TX, settled = 0, refunded = 0, status = 'pending', deadlineOffset = -60, ageSeconds = 0 }: AddTaskOptions = {},
): Promise<TaskRow> {
  await store.createTask({ taskId, walletAddress: REAL_WALLET });
  await store.updateTask(taskId, {
    escrow_tx: escrowTx,
    settled,
    refunded,
    status,
    deadline_unix: nowInt() + deadlineOffset,
  });
  if (ageSeconds) await ageTask(pool, taskId, ageSeconds);
  const row = await store.getTask(taskId);
  if (!row) throw new Error(`task ${taskId} was not created`);
  return row;
}

/** Throws: a refund function the test must never reach. */
export function neverCalled(): never {
  throw new Error('moved money on a task that was not authorised');
}

export const chainFound = (taskId: string) => ({ task_id: taskId, status: 'found' });
export const chainGone = (taskId: string) => ({ task_id: taskId, status: 'not_found' });

/**
 * One pg-mem database that can be connected to more than once, for the tests
 * that close the store and open it again (the Python ones reopened the same
 * SQLite file). Same setup as `memPool()`.
 */
export function reopenableMemDb(): { connect: () => Pool } {
  const db = newDb({ autoCreateForeignKeyIndices: true });
  db.public.registerFunction({
    name: 'length',
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string | null) => (value === null ? null : Array.from(value).length),
  });
  for (const statement of marketplaceSchemaStatements()) db.public.none(statement);
  const adapter = db.adapters.createPg() as { Pool: new () => Pool };
  return { connect: () => new adapter.Pool() };
}

/** The real-Postgres URL for the gated tests, or '' to skip them. */
export const TEST_PG_URL = process.env.MARKETPLACE_TEST_PG_URL ?? '';

/**
 * A pool on a schema of its own inside the throwaway database, with the
 * marketplace tables created in it, so a run starts from empty tables (what
 * the Python fixture's `DELETE FROM tasks` gave) without touching rows other
 * tests keep in `public`. `drop()` removes the schema and ends the pool.
 */
export async function isolatedPgPool(url: string): Promise<{ pool: Pool; schema: string; drop: () => Promise<void> }> {
  // Same guard as the Python `_pg_available`: these tests write and delete rows.
  if (url.replace(/\/+$/, '').split('?')[0]!.endsWith('/marketplace')) {
    throw new Error(
      "MARKETPLACE_TEST_PG_URL points at the application database 'marketplace'. " +
        'These tests write and delete rows. Use a throwaway database.',
    );
  }
  const schema = `store_test_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 10 });
  for (const statement of marketplaceSchemaStatements()) await pool.query(statement);
  return {
    pool,
    schema,
    drop: async () => {
      try {
        await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    },
  };
}
