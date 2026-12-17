// Ports agent/tests/test_sweeper_idempotency.py: the outer sweep cycle stamps
// the attempt BEFORE the refund call, `listExpired` backs off recently
// attempted tasks, and each cycle is capped. Per-task on-chain correctness is
// in refund-sweeper.test.ts.
import { beforeEach, expect, it } from 'vitest';
import { RuntimeError, nowSeconds } from '@/marketplace/common/py';
import { type RefundFn, sweepExpiredRefunds } from '@/marketplace/refunds/refund-sweeper';
import { TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';
import { nowInt, REAL_TX } from '@test/marketplace/store/store-helpers';

let store: TaskStore;

beforeEach(() => {
  store = new TaskStore(memPool());
});

async function createExpiredTask(taskId: string, secondsAgo = 60): Promise<void> {
  await store.createTask({
    taskId,
    walletAddress: 'GTEST',
    escrowTx: REAL_TX,
    deadlineUnix: nowInt() - secondsAgo,
    status: 'pending',
  });
}

/** The outer cycle just passes this through to processOneRefund. */
const FAKE_KP = {};

/** Default: escrow still on-chain, so not reconciled. */
const okStatusFn = (taskId: string) => ({ task_id: taskId, status: 'found' });

function makeRefundFn(calls: string[], { success = true, raiseExc }: { success?: boolean; raiseExc?: Error } = {}): RefundFn {
  return (_kp, taskId) => {
    calls.push(taskId);
    if (raiseExc) throw raiseExc;
    if (success) return { hash: `hash-${taskId}`, status: 'SUCCESS', error: null };
    return { hash: '', status: 'FAILED', error: 'synthetic test failure' };
  };
}

it('test_sweeper_marks_attempt_before_calling_refund', async () => {
  // The attempt marker must be written BEFORE the refund call returns: a crash between the two cannot allow a retry.
  await createExpiredTask('task-1');
  const seenAttemptAt: unknown[] = [];

  const refundFn: RefundFn = async (_kp, taskId) => {
    // The marker must already exist by the time refundFn runs.
    const row = await store.getTask(taskId);
    seenAttemptAt.push(row?.refund_attempted_at);
    return { hash: 'h', status: 'SUCCESS', error: null };
  };

  const result = await sweepExpiredRefunds(store, FAKE_KP, { refundFn, statusFn: okStatusFn });

  expect(seenAttemptAt).toHaveLength(1);
  expect(typeof seenAttemptAt[0]).toBe('number');
  expect(Math.abs((seenAttemptAt[0] as number) - nowSeconds())).toBeLessThanOrEqual(2); // pytest.approx(time.time(), abs=2)
  expect(result.refunded).toBe(1);
  expect(result.failed).toBe(0);
});

it('test_double_invocation_does_not_double_refund', async () => {
  await createExpiredTask('task-2');
  const calls: string[] = [];
  const refundFn = makeRefundFn(calls, { success: true });

  await sweepExpiredRefunds(store, FAKE_KP, { refundFn, statusFn: okStatusFn });
  await sweepExpiredRefunds(store, FAKE_KP, { refundFn, statusFn: okStatusFn });

  // The first sweep marks status="refunded", so listExpired excludes it; the retry interval would also block it.
  expect(calls).toEqual(['task-2']);
});

it('test_crash_between_refund_and_db_update_blocks_retry', async () => {
  // refundFn throws mid-call; the attempt marker must still block the next loop within the retry window.
  await createExpiredTask('task-3');
  const calls: string[] = [];
  const crashing = makeRefundFn(calls, { raiseExc: new RuntimeError('crashed mid-refund') });

  await sweepExpiredRefunds(store, FAKE_KP, { refundFn: crashing, statusFn: okStatusFn });

  const succeeding = makeRefundFn(calls, { success: true });
  await sweepExpiredRefunds(store, FAKE_KP, {
    refundFn: succeeding,
    statusFn: okStatusFn,
    retryIntervalSeconds: 600, // much longer than the test runtime
  });

  expect(calls, `Expected exactly one refund call (the first), got: ${JSON.stringify(calls)}`).toEqual(['task-3']);
});

it('test_retry_after_interval_elapsed', async () => {
  await createExpiredTask('task-4');
  const calls: string[] = [];
  const failing = makeRefundFn(calls, { success: false });

  await sweepExpiredRefunds(store, FAKE_KP, { refundFn: failing, statusFn: okStatusFn, retryIntervalSeconds: 0 });
  await sweepExpiredRefunds(store, FAKE_KP, { refundFn: failing, statusFn: okStatusFn, retryIntervalSeconds: 0 });

  expect(calls).toEqual(['task-4', 'task-4']);
});

it('test_per_sweep_rate_limit_caps_refunds', async () => {
  // 20 expired tasks but maxPerSweep=5: only 5 attempted in one cycle.
  for (let i = 0; i < 20; i++) await createExpiredTask(`task-batch-${i}`);
  const calls: string[] = [];
  const refundFn = makeRefundFn(calls, { success: true });

  const result = await sweepExpiredRefunds(store, FAKE_KP, { refundFn, statusFn: okStatusFn, maxPerSweep: 5 });

  expect(calls).toHaveLength(5);
  expect(result.refunded).toBe(5);
  expect(result.skipped).toBe(15);
});
