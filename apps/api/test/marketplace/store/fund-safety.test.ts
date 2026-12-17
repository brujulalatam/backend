// Ports agent/tests/test_fund_safety.py: housekeeping never loses a row that
// may still have money on the chain, and an unreadable entry is never claimed
// as returned. pg-mem and doubles for the chain.
import type { Pool } from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';
import { processOneRefund, sweepExpiredRefunds } from '@/marketplace/refunds/refund-sweeper';
import { TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';
import { addTask, DAY, ids, REAL_TASK_ID, REAL_TX } from '@test/marketplace/store/store-helpers';

const fakeKeypair = { public_key: 'GORCHESTRATOR' };

const succeeds = () => ({ hash: 'x', status: 'SUCCESS', error: null });
const notFound = () => ({ status: 'not_found' });

let pool: Pool;
let store: TaskStore;

beforeEach(() => {
  pool = memPool();
  store = new TaskStore(pool);
});

async function markUnreadable(taskId: string): Promise<void> {
  await processOneRefund(fakeKeypair, (await store.getTask(taskId))!, store, {
    refundFn: succeeds,
    statusFn: notFound,
  });
}

// ---------------------------------------------------------------------------
// 1. A live escrow older than the cleanup window
// ---------------------------------------------------------------------------

describe('TestCleanupNeverDropsOpenEscrows', () => {
  it('test_a_three_day_old_unsettled_hire_survives', async () => {
    // A real escrow transaction, neither settled nor refunded, older than the 24h window.
    await addTask(store, pool, 'live-escrow', { ageSeconds: 3 * DAY });

    const result = await store.cleanup(DAY);

    expect(
      await store.getTask('live-escrow'),
      'deleted the only local record of an escrow that may still hold funds',
    ).not.toBeNull();
    expect(result.deleted).toBe(0);
    expect(result.preserved_open).toBe(1);
  });

  it('test_settled_and_refunded_tasks_are_still_cleaned', async () => {
    // The money moved, so the row is ordinary housekeeping. The refunded one
    // carries a real transaction hash (without one UNPROVEN_REFUND_SQL keeps it).
    await addTask(store, pool, 'settled-old', { ageSeconds: 3 * DAY, settled: 1 });
    await addTask(store, pool, 'refunded-old', { ageSeconds: 3 * DAY, refunded: 1 });
    await store.updateTask('refunded-old', { refund_tx_hash: REAL_TX });

    const result = await store.cleanup(DAY);

    expect(result.deleted).toBe(2);
    expect(await store.getTask('settled-old')).toBeNull();
    expect(await store.getTask('refunded-old')).toBeNull();
  });

  it('test_a_task_that_never_locked_funds_is_cleaned', async () => {
    // No transaction hash means nothing ever reached the network.
    await addTask(store, pool, 'never-paid', { ageSeconds: 3 * DAY, escrowTx: '' });

    expect((await store.cleanup(DAY)).deleted).toBe(1);
    expect(await store.getTask('never-paid')).toBeNull();
  });

  it('test_a_fabricated_hash_does_not_buy_protection', async () => {
    // Rows left by tests carry values like "tx" or "mock_escrow_tx".
    await addTask(store, pool, 'fake-hash', { ageSeconds: 3 * DAY, escrowTx: 'mock_escrow_tx' });

    expect((await store.cleanup(DAY)).deleted).toBe(1);
  });

  it('test_recent_open_escrows_are_not_counted_as_preserved', async () => {
    // Only tasks old enough to be cleanup candidates count.
    await addTask(store, pool, 'fresh', { ageSeconds: 60 });

    const result = await store.cleanup(DAY);
    expect(result.preserved_open).toBe(0);
  });

  it('test_open_escrows_are_listable_for_reconciliation', async () => {
    // Preserving rows is only useful if somebody can find them.
    await addTask(store, pool, 'old-open', { ageSeconds: 3 * DAY });
    await addTask(store, pool, 'old-settled', { ageSeconds: 3 * DAY, settled: 1 });

    const openTasks = await store.listFinanciallyOpen(DAY);

    expect(ids(openTasks)).toEqual(['old-open']);
  });
});

// ---------------------------------------------------------------------------
// 2. An entry archived by TTL
// ---------------------------------------------------------------------------

describe('TestTtlArchivedEntry', () => {
  it('test_funds_are_never_marked_returned', async () => {
    // `not_found` is not evidence that anybody was paid back.
    await addTask(store, pool, 'ttl-gone', { ageSeconds: 3 * DAY });

    await markUnreadable('ttl-gone');

    const fresh = await store.getTask('ttl-gone');
    expect(fresh!.refunded, 'claimed a refund that cannot be demonstrated').toBe(0);
    expect(fresh!.status).toBe('escrow_entry_unreadable');
    expect(fresh!.refund_tx_hash, 'recorded a transaction hash for a refund that never happened').toBeFalsy();
  });

  it('test_the_record_survives_cleanup_afterwards', async () => {
    // The whole sequence: escrow goes unreadable, then housekeeping runs.
    await addTask(store, pool, 'ttl-gone', { ageSeconds: 3 * DAY });
    await markUnreadable('ttl-gone');

    await store.cleanup(DAY);

    expect(
      await store.getTask('ttl-gone'),
      'the task flagged for manual reconciliation was deleted by age',
    ).not.toBeNull();
  });

  it('test_it_leaves_an_actionable_trail', async () => {
    await addTask(store, pool, 'ttl-gone', { ageSeconds: 3 * DAY });
    await markUnreadable('ttl-gone');

    const fresh = await store.getTask('ttl-gone');
    expect(fresh!.refund_last_error).toContain('manual reconciliation');
    expect(fresh!.escrow_tx, 'lost the link to the on-chain escrow').toBe(REAL_TX);
  });
});

// ---------------------------------------------------------------------------
// 3. No infinite retries
// ---------------------------------------------------------------------------

describe('TestUnreadableStopsRetrying', () => {
  it('test_it_drops_out_of_the_expired_queue', async () => {
    await addTask(store, pool, 'unreadable', { ageSeconds: 3 * DAY, status: 'escrow_entry_unreadable' });

    const eligible = ids(await store.listExpired());

    expect(eligible, 'would be retried every sweep cycle, forever').not.toContain('unreadable');
  });

  it('test_a_second_sweep_does_not_pick_it_up_again', async () => {
    // End to end: one sweep marks it, the next must leave it alone.
    await addTask(store, pool, 'ttl-gone', { ageSeconds: 3 * DAY });
    let calls = 0;
    const refundFn = () => {
      calls += 1;
      return { hash: 'x', status: 'SUCCESS', error: null };
    };

    const first = await sweepExpiredRefunds(store, fakeKeypair, {
      refundFn,
      statusFn: notFound,
      retryIntervalSeconds: 0,
    });
    const second = await sweepExpiredRefunds(store, fakeKeypair, {
      refundFn,
      statusFn: notFound,
      retryIntervalSeconds: 0,
    });

    expect(first.unreadable).toBe(1);
    expect(second.unreadable, 'picked the task up again on the next cycle').toBe(0);
    expect(second.refunded).toBe(0);
    expect(second.failed).toBe(0);
    expect(calls, 'called refund on an entry the contract cannot read').toBe(0);
  });

  it('test_ordinary_expired_tasks_are_still_swept', async () => {
    // The exclusion must be narrow: a normal expired escrow still gets its refund attempt.
    await addTask(store, pool, 'ordinary', { ageSeconds: 3 * DAY });

    const result = await sweepExpiredRefunds(store, fakeKeypair, {
      refundFn: () => ({ hash: REAL_TX, status: 'SUCCESS', error: null }),
      statusFn: () => ({ status: 'found' }),
      retryIntervalSeconds: 0,
    });

    expect(result.refunded).toBe(1);
    expect((await store.getTask('ordinary'))!.refunded).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The combination that actually happened
// ---------------------------------------------------------------------------

it('test_the_070_usdc_scenario_end_to_end', async () => {
  // A hire locked USDC; it was never settled; 24 hours later housekeeping
  // deleted the row; later still, Soroban evicted the contract entry.
  await addTask(store, pool, 'orphan-candidate', { ageSeconds: 2 * DAY });

  // Housekeeping runs first: under the old code this deleted the row.
  await store.cleanup(DAY);
  expect(await store.getTask('orphan-candidate')).not.toBeNull();

  // Then the entry is evicted and the sweeper finds it unreadable.
  await sweepExpiredRefunds(store, fakeKeypair, { refundFn: succeeds, statusFn: notFound, retryIntervalSeconds: 0 });

  // Housekeeping runs again, and again, and again.
  for (let i = 0; i < 3; i++) await store.cleanup(DAY);

  const survivor = await store.getTask('orphan-candidate');
  expect(survivor, 'the escrow became unattributable again').not.toBeNull();
  expect(survivor!.escrow_tx).toBe(REAL_TX);
  expect(survivor!.refunded).toBe(0);
  expect(survivor!.status).toBe('escrow_entry_unreadable');
  // And it is in the queue a person reconciles.
  expect(ids(await store.listFinanciallyOpen())).toContain('orphan-candidate');
});

// ---------------------------------------------------------------------------
// 4. A refund the database claims but cannot show
// ---------------------------------------------------------------------------

describe('TestUnprovenRefundsSurviveCleanup', () => {
  // `refunded = 1` with no transaction hash is an assertion, not a record.

  it('test_a_refund_with_no_hash_is_kept', async () => {
    await addTask(store, pool, 'claimed', { ageSeconds: 3 * DAY, refunded: 1, status: 'refunded' });
    await store.updateTask('claimed', { refund_tx_hash: '' });

    const result = await store.cleanup(DAY);

    expect(
      await store.getTask('claimed'),
      'deleted the only local record of a refund nobody can demonstrate',
    ).not.toBeNull();
    expect(result.deleted).toBe(0);
    expect(result.preserved_open).toBe(1);
  });

  it('test_a_fixture_literal_does_not_count_as_a_hash', async () => {
    // The exact value found on the real row, and the others the suite leaves behind.
    const bogusHashes = ['h', 'x', 'ok', 'hash-task-2', 'task-a-hash'];
    for (const [i, bogus] of bogusHashes.entries()) {
      const tid = `claimed-${i}`;
      await addTask(store, pool, tid, { ageSeconds: 3 * DAY, refunded: 1, status: 'refunded' });
      await store.updateTask(tid, { refund_tx_hash: bogus });
    }

    expect((await store.cleanup(DAY)).deleted).toBe(0);
    expect(await store.listFinanciallyOpen()).toHaveLength(5);
  });

  it('test_a_claim_with_no_escrow_behind_it_is_cleaned', async () => {
    // No escrow transaction means no funds were ever locked, so the refund
    // claim has no money behind it.
    await addTask(store, pool, 'no-escrow', { ageSeconds: 3 * DAY, escrowTx: '', refunded: 1, status: 'refunded' });
    await store.updateTask('no-escrow', { refund_tx_hash: 'h' });
    await addTask(store, pool, 'fake-escrow', { ageSeconds: 3 * DAY, escrowTx: 'abc', refunded: 1, status: 'refunded' });
    await store.updateTask('fake-escrow', { refund_tx_hash: 'h' });

    expect((await store.cleanup(DAY)).deleted).toBe(2);
  });

  it('test_a_demonstrable_refund_is_still_cleaned', async () => {
    // The money moved and there is a transaction to point at.
    await addTask(store, pool, 'proven', { ageSeconds: 3 * DAY, refunded: 1, status: 'refunded' });
    await store.updateTask('proven', { refund_tx_hash: REAL_TX });

    expect((await store.cleanup(DAY)).deleted).toBe(1);
    expect(await store.getTask('proven')).toBeNull();
  });

  it('test_it_shows_up_in_the_reconciliation_queue', async () => {
    await addTask(store, pool, 'claimed', { ageSeconds: 2 * DAY, refunded: 1, status: 'refunded' });
    await store.updateTask('claimed', { refund_tx_hash: 'h' });

    expect(ids(await store.listFinanciallyOpen(DAY))).toContain('claimed');
  });

  it('test_the_real_rows_shape_survives_a_cold_start', async () => {
    // The row as it exists in `marketplace`, aged past the threshold, with
    // housekeeping running the way the sweeper loop runs it (no orchestrator key).
    await addTask(store, pool, REAL_TASK_ID, { ageSeconds: 2 * DAY, refunded: 1, status: 'refunded' });
    await store.updateTask(REAL_TASK_ID, { refund_tx_hash: 'h', refund_reason: 'deadline_expired' });

    for (let i = 0; i < 5; i++) await store.cleanup(DAY);

    const row = await store.getTask(REAL_TASK_ID);
    expect(row, 'the 0.675 USDC row was deleted again').not.toBeNull();
    expect(row!.escrow_tx, 'lost the link to the chain').toBe(REAL_TX);
  });
});
