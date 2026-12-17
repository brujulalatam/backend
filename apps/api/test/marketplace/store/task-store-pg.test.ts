// Ports agent/tests/test_task_store_pg.py: `TestTaskStoreSQLite` runs on
// pg-mem, `TestTaskStorePostgreSQL` on a real PostgreSQL (gated on
// MARKETPLACE_TEST_PG_URL, the TS name for the Python TEST_DATABASE_URL).
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { nowSeconds } from '@/marketplace/common/py';
import { TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';
import { ageTask, ids, isolatedPgPool, nowInt, REAL_TX, TEST_PG_URL } from '@test/marketplace/store/store-helpers';

describe('TestTaskStoreSQLite (on pg-mem)', () => {
  let pool: Pool;
  let store: TaskStore;

  beforeEach(() => {
    pool = memPool();
    store = new TaskStore(pool);
  });

  it('test_create_and_get_task', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GTEST', taskText: 'hello' });
    const task = await store.getTask('t1');
    expect(task).not.toBeNull();
    expect(task!.task_id).toBe('t1');
    expect(task!.wallet_address).toBe('GTEST');
    expect(task!.status).toBe('pending');
  });

  it('test_get_task_with_wallet_filter', async () => {
    await store.createTask({ taskId: 't2', walletAddress: 'GOWNER' });
    expect(await store.getTask('t2', 'GOWNER')).not.toBeNull();
    expect(await store.getTask('t2', 'GOTHER')).toBeNull();
  });

  it('test_update_task', async () => {
    await store.createTask({ taskId: 't3' });
    await store.updateTask('t3', { status: 'complete', result_json: '{"output":"done"}' });
    const task = await store.getTask('t3');
    expect(task!.status).toBe('complete');
    expect(task!.result_json).toBe('{"output":"done"}');
  });

  it('test_nonce_check_and_record', async () => {
    expect(await store.checkNonce('n1')).toBe(true);
    await store.recordNonce('n1');
    expect(await store.checkNonce('n1')).toBe(false);
  });

  it('test_nonce_idempotent_record', async () => {
    await store.recordNonce('n2');
    await store.recordNonce('n2'); // double-record must not raise
    expect(await store.checkNonce('n2')).toBe(false);
  });

  it('test_list_expired', async () => {
    await store.createTask({ taskId: 'active', deadlineUnix: nowInt() + 9999 });
    await store.createTask({ taskId: 'expired', deadlineUnix: nowInt() - 100 });
    const expired = ids(await store.listExpired());
    expect(expired).toContain('expired');
    expect(expired).not.toContain('active');
  });

  // SQLite-only: `TaskStore(db_path=...)` choosing SQLite over DATABASE_URL.
  // The TS store has no db_path and no SQLite backend; it always uses the
  // injected PG_POOL.
  it.skip('test_an_explicit_db_path_is_never_overridden_by_the_environment (SQLite-only)', () => {});

  it('test_cleanup', async () => {
    await store.createTask({ taskId: 'old' });
    await pool.query('UPDATE tasks SET created_at = $1 WHERE task_id = $2', [nowSeconds() - 200000, 'old']);
    const deleted = await store.cleanup(100000);
    expect(deleted.deleted).toBe(1);
    expect(await store.getTask('old')).toBeNull();
  });
});

describe.skipIf(!TEST_PG_URL)('TestTaskStorePostgreSQL (real PostgreSQL)', () => {
  let pool: Pool;
  let drop: () => Promise<void>;
  let store: TaskStore;
  const run = `${Date.now().toString(36)}${Math.random().toString(16).slice(2, 6)}`;
  const id = (name: string) => `${name}-${run}`;

  beforeAll(async () => {
    ({ pool, drop } = await isolatedPgPool(TEST_PG_URL));
  });

  afterAll(async () => {
    await drop?.();
  });

  // The Python fixture emptied both tables; here they live in a schema of this
  // run's own (see `isolatedPgPool`), so emptying them touches nothing else.
  beforeEach(async () => {
    store = new TaskStore(pool);
    await pool.query('DELETE FROM tasks');
    await pool.query('DELETE FROM nonces');
  });

  it('test_create_and_get_task', async () => {
    await store.createTask({ taskId: id('pg-t1'), walletAddress: 'GTEST', taskText: 'hello pg' });
    const task = await store.getTask(id('pg-t1'));
    expect(task).not.toBeNull();
    expect(task!.task_id).toBe(id('pg-t1'));
    expect(task!.wallet_address).toBe('GTEST');
  });

  it('test_wallet_filter', async () => {
    await store.createTask({ taskId: id('pg-t2'), walletAddress: 'GOWNER' });
    expect(await store.getTask(id('pg-t2'), 'GOWNER')).not.toBeNull();
    expect(await store.getTask(id('pg-t2'), 'GOTHER')).toBeNull();
  });

  it('test_update_task', async () => {
    await store.createTask({ taskId: id('pg-t3') });
    await store.updateTask(id('pg-t3'), { status: 'complete' });
    const task = await store.getTask(id('pg-t3'));
    expect(task!.status).toBe('complete');
  });

  it('test_nonce_replay_protection', async () => {
    expect(await store.checkNonce(id('pg-n1'))).toBe(true);
    await store.recordNonce(id('pg-n1'));
    expect(await store.checkNonce(id('pg-n1'))).toBe(false);
  });

  it('test_list_expired', async () => {
    await store.createTask({ taskId: id('pg-active'), deadlineUnix: nowInt() + 9999 });
    await store.createTask({ taskId: id('pg-expired'), deadlineUnix: nowInt() - 100 });
    const expired = ids(await store.listExpired());
    expect(expired).toContain(id('pg-expired'));
    expect(expired).not.toContain(id('pg-active'));
  });

  it('test_refund_hold_survives_in_postgres', async () => {
    const held = id('pg-hold');
    await store.createTask({ taskId: held, walletAddress: 'GOWNER', deadlineUnix: nowInt() - 100 });
    await store.updateTask(held, { escrow_tx: REAL_TX });
    expect(ids(await store.listExpired())).toContain(held);

    expect(await store.holdRefund(held, 'investigation open')).toBe(true);

    expect(await store.isRefundHeld(held)).toBe(true);
    expect(ids(await store.listExpired())).not.toContain(held);
    expect(ids(await store.listRefundHolds())).toEqual([held]);

    expect(await store.releaseRefundHold(held, 'approved')).toBe(true);
    expect(ids(await store.listExpired())).toContain(held);
  });

  it('test_a_held_row_is_preserved_by_cleanup_in_postgres', async () => {
    // The real row's shape: contaminated with refunded = 1, so only the hold protects it.
    const heldOld = id('pg-held-old');
    await store.createTask({ taskId: heldOld, walletAddress: 'GOWNER' });
    await store.updateTask(heldOld, { escrow_tx: REAL_TX, refunded: 1, status: 'refunded' });
    await ageTask(pool, heldOld, 5 * 86400);
    await store.holdRefund(heldOld, 'live escrow, false refunded flag');

    const result = await store.cleanup(86400);

    expect(await store.getTask(heldOld)).not.toBeNull();
    expect(result.deleted).toBe(0);
    expect(result.preserved_open).toBe(1);
  });

  it('test_a_null_hold_does_not_hide_a_row_in_postgres', async () => {
    // The migration path: a NULL refund_hold must read as "not held".
    const nullHold = id('pg-null-hold');
    await store.createTask({ taskId: nullHold, walletAddress: 'GOWNER', deadlineUnix: nowInt() - 100 });
    await store.updateTask(nullHold, { escrow_tx: REAL_TX });
    await pool.query('UPDATE tasks SET refund_hold = NULL WHERE task_id = $1', [nullHold]);

    expect((await store.getTask(nullHold))!.refund_hold).toBeNull();
    expect(ids(await store.listExpired())).toContain(nullHold);
    expect(await store.isRefundHeld(nullHold)).toBe(false);
  });
});
