// Ports agent/tests/test_refund_hold.py: `TaskStore.holdRefund` (a protection
// that is a fact on the row) and `refundAuthorisation` (the sweeper's own
// refusal, re-checked per task). pg-mem and doubles for the chain.
import type { Pool } from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';
import { nowSeconds, ValueError } from '@/marketplace/common/py';
import {
  OUTCOME_REFUSED,
  processOneRefund,
  refundAuthorisation,
  STATUS_ENTRY_UNREADABLE,
  sweepExpiredRefunds,
} from '@/marketplace/refunds/refund-sweeper';
import { TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';
import {
  addTask,
  chainFound,
  chainGone,
  DAY,
  ids,
  neverCalled,
  REAL_TASK_ID,
  REAL_TX,
  reopenableMemDb,
} from '@test/marketplace/store/store-helpers';

/** Present, loaded, usable. The protection must not need it to be absent. */
const fakeKeypair = { public_key: 'GAT6TN4C2ECKUMKZTTRQS65RATLH7W7FG3UYPBQEWTEWL5PET2WR3F6X' };

const refundSucceeds = () => ({ hash: REAL_TX, status: 'SUCCESS', error: null });

let pool: Pool;
let store: TaskStore;

beforeEach(() => {
  pool = memPool();
  store = new TaskStore(pool);
});

// ---------------------------------------------------------------------------
// 1. The hold
// ---------------------------------------------------------------------------

describe('TestHoldKeepsTheSweeperAway', () => {
  it('test_a_held_task_never_enters_the_expired_queue', async () => {
    await addTask(store, pool, 'held');
    expect(ids(await store.listExpired())).toContain('held');

    await store.holdRefund('held', '0.675 USDC under investigation');

    expect(ids(await store.listExpired()), 'a held escrow was offered to the sweeper').not.toContain('held');
  });

  it('test_the_sweeper_does_not_touch_it_even_with_a_key_loaded', async () => {
    await addTask(store, pool, 'held');
    await store.holdRefund('held', 'keep for the demo');

    const result = await sweepExpiredRefunds(store, fakeKeypair, {
      refundFn: neverCalled,
      statusFn: chainFound,
      retryIntervalSeconds: 0,
    });

    expect(result.refunded).toBe(0);
    const row = await store.getTask('held');
    expect(row!.refunded).toBe(0);
    expect(row!.refund_tx_hash).toBeFalsy();
    expect(row!.refund_attempts).toBe(0);
  });

  it('test_process_one_refund_refuses_a_held_task_handed_to_it_directly', async () => {
    // Defence in depth: the filter and the payment are in different places,
    // and only one of them moves money.
    await addTask(store, pool, 'held');
    await store.holdRefund('held', 'investigation');

    const report = await processOneRefund(fakeKeypair, (await store.getTask('held'))!, store, {
      refundFn: neverCalled,
      statusFn: chainFound,
    });

    expect(report.outcome).toBe(OUTCOME_REFUSED);
    expect(report.reason).toContain('refund hold is set');
    expect(report.reason).toContain('investigation');
  });

  it('test_a_hold_outranks_an_unreadable_entry', async () => {
    // `not_found` is not authorisation either, not even to rewrite the row's
    // status. The hold is checked before the chain is consulted.
    await addTask(store, pool, 'held');
    await store.holdRefund('held', 'investigation');

    const report = await processOneRefund(fakeKeypair, (await store.getTask('held'))!, store, {
      refundFn: neverCalled,
      statusFn: chainGone,
    });

    expect(report.outcome).toBe(OUTCOME_REFUSED);
    expect((await store.getTask('held'))!.status).not.toBe(STATUS_ENTRY_UNREADABLE);
  });

  it('test_a_held_row_survives_cleanup_however_old', async () => {
    // A held row whose own fields say the money already went back:
    // FINANCIALLY_OPEN_SQL does not match it, so the hold is the only thing
    // preserving it.
    await addTask(store, pool, 'held', { ageSeconds: 30 * DAY, refunded: 1, status: 'refunded' });
    await store.holdRefund('held', 'false refunded=1, real money on chain');

    const result = await store.cleanup(DAY);

    expect(await store.getTask('held')).not.toBeNull();
    expect(result.deleted).toBe(0);
    expect(result.preserved_open).toBe(1);
  });

  it('test_the_hold_survives_reopening_the_database', async () => {
    // It is a column, not process state: a restart, a backup restore or a
    // migration carries it. (Python reopened the SQLite file; here a second
    // pool on the same pg-mem database.)
    const db = reopenableMemDb();
    const first = db.connect();
    const firstStore = new TaskStore(first);
    await addTask(firstStore, first, 'held');
    await firstStore.holdRefund('held', 'investigation');

    const second = db.connect();
    try {
      const reopened = new TaskStore(second);
      expect(await reopened.isRefundHeld('held')).toBe(true);
      expect(ids(await reopened.listExpired())).not.toContain('held');
    } finally {
      await second.end();
      await first.end();
    }
  });

  it('test_a_hold_is_visible', async () => {
    await addTask(store, pool, 'held');
    await addTask(store, pool, 'ordinary');
    await store.holdRefund('held', '0.675 USDC, investigation open');

    const holds = await store.listRefundHolds();

    expect(ids(holds)).toEqual(['held']);
    expect(holds[0]!.refund_hold_reason).toBe('0.675 USDC, investigation open');
    expect(holds[0]!.escrow_tx).toBe(REAL_TX);
  });

  it('test_it_also_shows_up_in_the_reconciliation_queue', async () => {
    await addTask(store, pool, 'held', { ageSeconds: 2 * DAY, refunded: 1, status: 'refunded' });
    await store.holdRefund('held', 'investigation');

    expect(ids(await store.listFinanciallyOpen(DAY))).toContain('held');
  });
});

describe('TestHoldRequiresAReason', () => {
  it.each(['', '   ', null])('test_holding_without_one_is_refused[%j]', async (reason) => {
    await addTask(store, pool, 't');
    await expect(store.holdRefund('t', reason as string)).rejects.toThrow(ValueError);
    expect(await store.isRefundHeld('t')).toBe(false);
  });

  it.each(['', '   ', null])('test_releasing_without_one_is_refused[%j]', async (reason) => {
    await addTask(store, pool, 't');
    await store.holdRefund('t', 'investigation');
    await expect(store.releaseRefundHold('t', reason as string)).rejects.toThrow(ValueError);
    expect(await store.isRefundHeld('t'), 'a hold was lifted with no record').toBe(true);
  });

  it('test_a_missing_task_reports_it_rather_than_pretending', async () => {
    expect(await store.holdRefund('does-not-exist', 'x')).toBe(false);
    expect(await store.releaseRefundHold('does-not-exist', 'x')).toBe(false);
  });
});

describe('TestReleaseIsDeliberate', () => {
  it('test_releasing_re_arms_the_sweeper', async () => {
    await addTask(store, pool, 't');
    await store.holdRefund('t', 'investigation');
    expect(ids(await store.listExpired())).not.toContain('t');

    await store.releaseRefundHold('t', 'investigation closed, refund approved');

    expect(ids(await store.listExpired())).toContain('t');
    const result = await sweepExpiredRefunds(store, fakeKeypair, {
      refundFn: refundSucceeds,
      statusFn: chainFound,
      retryIntervalSeconds: 0,
    });
    expect(result.refunded).toBe(1);
  });

  it('test_the_row_keeps_the_last_thing_a_person_said', async () => {
    await addTask(store, pool, 't');
    await store.holdRefund('t', 'investigation');
    await store.releaseRefundHold('t', 'Andrea approved on 2026-10-21');

    const row = await store.getTask('t');
    expect(row!.refund_hold).toBe(0);
    expect(row!.refund_hold_reason).toBe('released: Andrea approved on 2026-10-21');
  });

  it('test_nothing_else_lifts_a_hold', async () => {
    // Not a status change, not a settle flag, not housekeeping.
    await addTask(store, pool, 't');
    await store.holdRefund('t', 'investigation');

    await store.updateTask('t', { status: 'pending', refunded: 0, settled: 0, refund_attempts: 0, refund_last_error: '' });
    await store.cleanup(0);
    await store.markRefundAttempted('t');

    expect(await store.isRefundHeld('t')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. The business condition
// ---------------------------------------------------------------------------

describe('TestAbsenceIsNotAuthorisation', () => {
  // Each case: a condition that is missing, not a condition that forbids.

  it('test_no_deadline_at_all', async () => {
    await addTask(store, pool, 't');
    await store.updateTask('t', { deadline_unix: 0 });
    expect(refundAuthorisation((await store.getTask('t'))!)).toContain('no deadline');
  });

  it('test_a_deadline_still_in_the_future', async () => {
    await addTask(store, pool, 't', { deadlineOffset: 3600 });
    expect(refundAuthorisation((await store.getTask('t'))!)).toContain('deadline has not passed');
  });

  it('test_no_escrow_transaction', async () => {
    await addTask(store, pool, 't', { escrowTx: '' });
    expect(refundAuthorisation((await store.getTask('t'))!)).toContain('no funds were ever locked');
  });

  it('test_an_escrow_transaction_that_is_not_one', async () => {
    // The exact values left on rows by old test runs.
    for (const bogus of ['tx', 'abc', 'mock_escrow_tx']) {
      await addTask(store, pool, bogus, { escrowTx: bogus });
      const blocked = refundAuthorisation((await store.getTask(bogus))!);
      expect(blocked).not.toBeNull();
      expect(blocked).toContain('transaction hash');
    }
  });

  it('test_already_settled', async () => {
    await addTask(store, pool, 't', { settled: 1, status: 'pending' });
    expect(refundAuthorisation((await store.getTask('t'))!)).toContain('settled');
  });

  it('test_already_refunded', async () => {
    await addTask(store, pool, 't', { refunded: 1, status: 'pending' });
    expect(refundAuthorisation((await store.getTask('t'))!)).toContain('already marked refunded');
  });

  it.each(['refunded', 'settled', 'complete', 'refund_failed', STATUS_ENTRY_UNREADABLE])(
    'test_a_terminal_status[%s]',
    async (status) => {
      await addTask(store, pool, 't', { status });
      expect(refundAuthorisation((await store.getTask('t'))!)).toContain('terminal status');
    },
  );

  it('test_an_empty_row_is_refused_rather_than_accepted_by_default', () => {
    // The shape a bug upstream would hand it. Nothing present, nothing authorised.
    expect(refundAuthorisation({ task_id: 'x' })).not.toBeNull();
  });

  it('test_a_refusal_costs_nothing', async () => {
    // Not a failure: no attempt counter, no dead-letter, no stamp.
    await addTask(store, pool, 't', { deadlineOffset: 3600 });

    const result = await sweepExpiredRefunds(store, fakeKeypair, {
      refundFn: neverCalled,
      statusFn: chainFound,
      retryIntervalSeconds: 0,
    });

    const row = await store.getTask('t');
    expect(result.failed).toBe(0);
    expect(result.dead_letter).toBe(0);
    expect(row!.refund_attempts).toBe(0);
    expect(row!.status).toBe('pending');
    expect(row!.refund_attempted_at).toBeFalsy();
  });

  it('test_the_guard_is_narrow', async () => {
    // All conditions present: the refund happens. A guard that blocks
    // everything protects nothing worth protecting.
    await addTask(store, pool, 'ordinary');
    expect(refundAuthorisation((await store.getTask('ordinary'))!)).toBeNull();

    const result = await sweepExpiredRefunds(store, fakeKeypair, {
      refundFn: refundSucceeds,
      statusFn: chainFound,
      retryIntervalSeconds: 0,
    });

    expect(result).toEqual({ refunded: 1, unreadable: 0, refused: 0, failed: 0, dead_letter: 0, skipped: 0 });
  });
});

// ---------------------------------------------------------------------------
// The reason this file exists
// ---------------------------------------------------------------------------

it('test_correcting_the_contaminated_row_no_longer_arms_the_refund', async () => {
  // The real row carries refunded = 1 and status = 'refunded', written by a
  // test fixture, while the contract entry is live. Hold first, then correct,
  // and the sweeper still declines, on the hold, for a stated reason.
  await addTask(store, pool, REAL_TASK_ID, {
    ageSeconds: 5 * DAY,
    refunded: 1, // false: contract entry is live
    status: 'refunded', // false
  });

  // Step 1, the protection, before touching anything else.
  expect(
    await store.holdRefund(
      REAL_TASK_ID,
      '0.675 USDC live on chain; row contaminated by a test fixture; investigation open, no refund authorised',
    ),
  ).toBe(true);

  // Step 2, the correction that has to be approved.
  await store.updateTask(REAL_TASK_ID, { refunded: 0, status: 'pending' });

  // Every other condition the sweeper checks is now true.
  const row = await store.getTask(REAL_TASK_ID);
  expect(row!.settled === 0 && row!.refunded === 0).toBe(true);
  expect(row!.deadline_unix).toBeLessThan(nowSeconds());
  expect(row!.escrow_tx).toHaveLength(64);

  // And it is still not touched.
  expect(ids(await store.listExpired())).not.toContain(REAL_TASK_ID);
  const result = await sweepExpiredRefunds(store, fakeKeypair, {
    refundFn: neverCalled,
    statusFn: chainFound,
    retryIntervalSeconds: 0,
  });
  expect(result.refunded).toBe(0);

  // Housekeeping does not delete it either, five days old and corrected.
  await store.cleanup(DAY);
  expect(await store.getTask(REAL_TASK_ID)).not.toBeNull();

  // Handed straight to the payment function, it is refused by name.
  const report = await processOneRefund(fakeKeypair, (await store.getTask(REAL_TASK_ID))!, store, {
    refundFn: neverCalled,
    statusFn: chainFound,
  });
  expect(report.outcome).toBe(OUTCOME_REFUSED);
  expect(report.reason).toContain('investigation open');
});
