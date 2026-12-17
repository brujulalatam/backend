// Ports agent/tests/test_refund_sweeper.py: `processOneRefund` only marks a
// row refunded on a confirmed on-chain SUCCESS, counts failures, dead-letters
// after the attempt budget and never records an unreadable entry as refunded.
// Network calls are injected (refundFn / statusFn); the store is pg-mem.
import type { Pool } from 'pg';
import { DataType, newDb } from 'pg-mem';
import { beforeEach, expect, it } from 'vitest';
import { RuntimeError } from '@/marketplace/common/py';
import { marketplaceSchemaStatements } from '@/marketplace/migrations';
import { processOneRefund, type RefundFn, sweepExpiredRefunds } from '@/marketplace/refunds/refund-sweeper';
import { waitForTxConfirmation } from '@/marketplace/stellar/soroban';
import { type TaskRow, TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';
import { ids, nowInt, REAL_TX } from '@test/marketplace/store/store-helpers';

/** Stand-in for a Stellar keypair: only forwarded to refundFn, which ignores it. */
const fakeKeypair = { public_key: 'GORCH00000000000000000000000000000000000000000000000000000' };

const found = () => ({ status: 'found' });
const notFound = () => ({ status: 'not_found' });

let pool: Pool;
let store: TaskStore;

beforeEach(() => {
  pool = memPool();
  store = new TaskStore(pool);
});

/** Task the sweeper picks up: expired deadline, unsettled, unrefunded, non-terminal, real escrow tx. */
async function makeExpiredTask(taskId = 'task-001'): Promise<TaskRow> {
  await store.createTask({
    taskId,
    walletAddress: 'GUSER000000000000000000000000000000000000000000000000000000',
    agentHandle: 'research-agent',
    taskText: 'anything',
    escrowTx: REAL_TX,
    deadlineUnix: nowInt() - 60,
    status: 'pending',
  });
  return (await store.getTask(taskId))!;
}

async function fresh(taskId: string): Promise<TaskRow> {
  return (await store.getTask(taskId))!;
}

it('test_old_db_gets_new_columns_on_init', async () => {
  // Python: an old-schema SQLite file acquires the refund columns when the
  // store opens it. The TS equivalent is the migration's
  // `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` run over the old PG schema.
  // `noAstCoverageCheck`: pg-mem refuses a `CREATE TABLE IF NOT EXISTS` whose
  // columns it does not apply because the table already exists; Postgres
  // treats it as a no-op, which is what the migration relies on.
  const db = newDb({ noAstCoverageCheck: true });
  db.public.registerFunction({
    name: 'length',
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string | null) => (value === null ? null : Array.from(value).length),
  });
  db.public.none(`
    CREATE TABLE tasks (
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
      refunded INTEGER DEFAULT 0
    );
    CREATE TABLE nonces (nonce TEXT PRIMARY KEY, seen_at DOUBLE PRECISION NOT NULL);
  `);

  for (const statement of marketplaceSchemaStatements()) db.public.none(statement); // migration runs on open

  const cols = new Set(
    db.public
      .many("SELECT column_name FROM information_schema.columns WHERE table_name = 'tasks'")
      .map((row: { column_name: string }) => row.column_name),
  );
  expect(cols.has('refund_attempts')).toBe(true);
  expect(cols.has('refund_tx_hash')).toBe(true);
  expect(cols.has('refund_last_error')).toBe(true);
});

it('test_marks_refunded_only_on_chain_success', async () => {
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'deadbeef', status: 'SUCCESS', error: null }),
    statusFn: found,
  });

  const row = await fresh(task.task_id);
  expect(row.refunded).toBe(1);
  expect(row.status).toBe('refunded');
});

it('test_records_tx_hash_on_success', async () => {
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'abc123hashvalue', status: 'SUCCESS', error: null }),
    statusFn: found,
  });

  expect((await fresh(task.task_id)).refund_tx_hash).toBe('abc123hashvalue');
});

it('test_does_not_mark_refunded_on_chain_failure', async () => {
  // Tx submitted but the contract reverted on-chain: the DB must NOT report a refund that did not happen.
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'f00ba4', status: 'FAILED', error: 'HostError: Contract #4 (deadline not yet expired)' }),
    statusFn: found,
  });

  const row = await fresh(task.task_id);
  expect(row.refunded).toBe(0);
  expect(row.status).not.toBe('refunded');
  expect(row.refund_attempts).toBe(1);
});

it('test_records_last_error_on_failure', async () => {
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'x', status: 'FAILED', error: 'specific reason' }),
    statusFn: found,
  });

  expect(String((await fresh(task.task_id)).refund_last_error || '')).toContain('specific reason');
});

it('test_handles_network_exception_without_marking', async () => {
  // Transient network error: increment attempts; do NOT mark refunded.
  const task = await makeExpiredTask();
  const boom: RefundFn = () => {
    throw new RuntimeError('connection reset');
  };

  await processOneRefund(fakeKeypair, task, store, { refundFn: boom, statusFn: found });

  const row = await fresh(task.task_id);
  expect(row.refunded).toBe(0);
  expect(row.refund_attempts).toBe(1);
  expect(String(row.refund_last_error || '')).toContain('connection reset');
});

it('test_marks_dead_letter_after_max_attempts', async () => {
  const task = await makeExpiredTask();
  const refundFn = () => ({ hash: 'x', status: 'FAILED', error: 'still failing' });

  // max_attempts = 5; refresh between calls so the attempt count carries through.
  for (let i = 0; i < 5; i++) {
    const current = await fresh(task.task_id);
    await processOneRefund(fakeKeypair, current, store, { refundFn, statusFn: found });
  }

  const row = await fresh(task.task_id);
  expect(row.refund_attempts).toBe(5);
  expect(row.status).toBe('refund_failed'); // dead-letter, no further retry
});

it('test_dead_letter_task_not_returned_by_list_expired', async () => {
  const task = await makeExpiredTask();
  await store.updateTask(task.task_id, { status: 'refund_failed', refund_attempts: 5 });

  expect(ids(await store.listExpired())).not.toContain(task.task_id);
});

it('test_unreadable_escrow_stops_retrying_without_calling_refund', async () => {
  // An entry the contract cannot read is terminal, and refund is not retried.
  const task = await makeExpiredTask();
  let refundCalls = 0;
  const refundFn = () => {
    refundCalls += 1;
    return { hash: 'should-not-happen', status: 'SUCCESS', error: null };
  };

  await processOneRefund(fakeKeypair, task, store, { refundFn, statusFn: notFound });

  expect((await fresh(task.task_id)).status).toBe('escrow_entry_unreadable');
  expect(refundCalls).toBe(0);
});

it('test_unreadable_escrow_is_never_recorded_as_refunded', async () => {
  // `get_escrow` traps identically for a resolved entry and one evicted by
  // TTL, and an evicted entry can still have funds in the contract.
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'h', status: 'SUCCESS', error: null }),
    statusFn: notFound,
  });

  const row = await fresh(task.task_id);
  expect(row.refunded, 'claimed a refund that cannot be demonstrated').toBe(0);
  expect(row.status).not.toBe('refunded');
  // And it must leave a trail a person can act on.
  expect(row.refund_last_error).toContain('manual reconciliation');
});

it('test_unreadable_is_counted_apart_from_refunded', async () => {
  // A sweep must not fold unaccounted escrows into its refund total.
  const task = await makeExpiredTask();
  const result = await sweepExpiredRefunds(store, fakeKeypair, {
    refundFn: () => ({ hash: 'h', status: 'SUCCESS', error: null }),
    statusFn: notFound,
  });

  expect(result.unreadable).toBe(1);
  expect(result.refunded).toBe(0);
  expect(result.failed).toBe(0);
  expect((await fresh(task.task_id)).refunded).toBe(0);
});

it('test_list_expired_skips_already_refunded', async () => {
  const task = await makeExpiredTask();
  await store.updateTask(task.task_id, { refunded: 1, status: 'refunded' });
  expect(ids(await store.listExpired())).not.toContain(task.task_id);
});

it('test_list_expired_skips_complete_tasks', async () => {
  const task = await makeExpiredTask();
  await store.updateTask(task.task_id, { status: 'complete' });
  expect(ids(await store.listExpired())).not.toContain(task.task_id);
});

it('test_list_expired_skips_settled_tasks', async () => {
  const task = await makeExpiredTask();
  await store.updateTask(task.task_id, { settled: 1, status: 'settled' });
  expect(ids(await store.listExpired())).not.toContain(task.task_id);
});

it('test_processes_all_when_one_fails', async () => {
  // Middle task fails: first and last must still be handled correctly.
  const a = await makeExpiredTask('task-a');
  const b = await makeExpiredTask('task-b');
  const c = await makeExpiredTask('task-c');

  const refundFn: RefundFn = (_kp, tid) =>
    tid === 'task-b'
      ? { hash: 'x', status: 'FAILED', error: 'b unlucky' }
      : { hash: `${tid}-hash`, status: 'SUCCESS', error: null };

  for (const t of [a, b, c]) await processOneRefund(fakeKeypair, t, store, { refundFn, statusFn: found });

  const fa = await fresh('task-a');
  const fb = await fresh('task-b');
  const fc = await fresh('task-c');

  expect(fa.refunded === 1 && fa.status === 'refunded').toBe(true);
  expect(fb.refunded === 0 && fb.status !== 'refunded').toBe(true);
  expect(fc.refunded === 1 && fc.status === 'refunded').toBe(true);
});

// Inspects Python source (`inspect.getsource(e.refund_escrow)` contains "status").
// The TS equivalent is a type: EscrowClient.refundEscrow/settleEscrow return a
// TxSubmission, which tsc checks.
it.skip('test_escrow_helpers_return_status_dict (inspects Python source)', () => {});

it('test_wait_for_tx_confirmation_exists', () => {
  expect(typeof waitForTxConfirmation).toBe('function');
});

it('test_refund_reason_recorded_on_success', async () => {
  // Default reason is deadline_expired: distinguishes sweeper refunds from manual/reconciled ones.
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'h', status: 'SUCCESS', error: null }),
    statusFn: found,
  });

  expect((await fresh(task.task_id)).refund_reason).toBe('deadline_expired');
});

it('test_refund_reason_records_reconciled_when_chain_gone', async () => {
  // Escrow already gone on-chain: the reason must be `reconciled_chain_gone`, not `deadline_expired`.
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'x', status: 'SUCCESS', error: null }),
    statusFn: notFound,
  });

  expect((await fresh(task.task_id)).refund_reason).toBe('reconciled_chain_gone');
});

it('test_refund_reason_can_be_overridden_by_caller', async () => {
  // Manual refunds (admin tool, ops script) must be able to label themselves.
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'h', status: 'SUCCESS', error: null }),
    statusFn: found,
    reason: 'manual_ops_intervention',
  });

  expect((await fresh(task.task_id)).refund_reason).toBe('manual_ops_intervention');
});

it('test_report_dict_includes_reason', async () => {
  // The report must include the reason so the sweeper can log it without re-reading the DB.
  const task = await makeExpiredTask();
  const report = await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'h', status: 'SUCCESS', error: null }),
    statusFn: found,
  });
  expect(report.reason).toBe('deadline_expired');
});

it('test_timeout_status_does_not_mark_refunded', async () => {
  // TIMEOUT (no terminal status in the poll window) is a failure: increment attempts, do NOT mark refunded.
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'h', status: 'TIMEOUT', error: 'no terminal status in 30s' }),
    statusFn: found,
  });

  const row = await fresh(task.task_id);
  expect(row.refunded).toBe(0);
  expect(row.status).not.toBe('refunded');
  expect(row.refund_attempts).toBe(1);
  expect(String(row.refund_last_error || '')).toContain('TIMEOUT');
});

it('test_submitted_status_does_not_mark_refunded', async () => {
  // SUBMITTED (not confirmed) must not count as success.
  const task = await makeExpiredTask();
  await processOneRefund(fakeKeypair, task, store, {
    refundFn: () => ({ hash: 'h', status: 'SUBMITTED', error: null }),
    statusFn: found,
  });

  const row = await fresh(task.task_id);
  expect(row.refunded).toBe(0);
  expect(row.status).not.toBe('refunded');
  expect(row.refund_attempts).toBe(1);
});

it('test_status_fn_exception_does_not_block_refund', async () => {
  // If statusFn throws (RPC down), the sweeper must still attempt the refund.
  const task = await makeExpiredTask();
  const statusFn = () => {
    throw new RuntimeError('rpc unreachable');
  };
  let refundCalls = 0;
  const refundFn = () => {
    refundCalls += 1;
    return { hash: 'ok', status: 'SUCCESS', error: null };
  };

  await processOneRefund(fakeKeypair, task, store, { refundFn, statusFn });

  const row = await fresh(task.task_id);
  expect(refundCalls).toBe(1);
  expect(row.refunded).toBe(1);
  expect(row.status).toBe('refunded');
});

it('test_outcome_string_matches_each_branch', async () => {
  const taskA = await makeExpiredTask('outcome-a');
  const taskB = await makeExpiredTask('outcome-b');
  const taskC = await makeExpiredTask('outcome-c');
  await makeExpiredTask('outcome-d');

  const success = await processOneRefund(fakeKeypair, taskA, store, {
    refundFn: () => ({ hash: 'h', status: 'SUCCESS', error: null }),
    statusFn: found,
  });
  const reconciled = await processOneRefund(fakeKeypair, taskB, store, {
    refundFn: () => ({ hash: 'h', status: 'SUCCESS', error: null }),
    statusFn: notFound,
  });
  const retry = await processOneRefund(fakeKeypair, taskC, store, {
    refundFn: () => ({ hash: 'h', status: 'FAILED', error: 'x' }),
    statusFn: found,
  });
  // Burn task D's attempt budget first so the next failure hits dead-letter.
  await store.updateTask('outcome-d', { refund_attempts: 4 });
  const refreshed = await fresh('outcome-d');
  const dead = await processOneRefund(fakeKeypair, refreshed, store, {
    refundFn: () => ({ hash: 'h', status: 'FAILED', error: 'x' }),
    statusFn: found,
  });

  expect(success.outcome).toBe('refunded');
  // Renamed from "reconciled": an unreadable entry is unaccounted for.
  expect(reconciled.outcome).toBe('unreadable');
  expect(retry.outcome).toBe('retry_scheduled');
  expect(dead.outcome).toBe('dead_letter');
});
