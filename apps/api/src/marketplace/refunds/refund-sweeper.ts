import { errorMessage, errorWithType, nowSeconds, pyStrip, pyStrRepr } from '@/marketplace/common/py';
import type { TaskStore } from '@/marketplace/store/task-store';

/**
 * Escrow refund sweeper. Port of `research_agent.refund_sweeper`.
 *
 * - The row is only marked refunded when the on-chain refund is confirmed
 *   SUCCESS (not merely submitted).
 * - Failures bump a retry counter and record the error; after
 *   `MAX_REFUND_ATTEMPTS` the task is dead-lettered (`refund_failed`).
 * - An escrow entry the contract cannot read is never recorded as refunded:
 *   it is marked `escrow_entry_unreadable` for a human to reconcile.
 * - Every task passes `refundAuthorisation` before any network call.
 */
export const MAX_REFUND_ATTEMPTS = 5;
export const REASON_DEADLINE_EXPIRED = 'deadline_expired';
export const REASON_RECONCILED_GONE = 'reconciled_chain_gone';
export const STATUS_ENTRY_UNREADABLE = 'escrow_entry_unreadable';
export const OUTCOME_REFUSED = 'refused';
const TX_HASH_LENGTH = 64;

export type RefundResult = { hash?: string | null; status?: string | null; error?: string | null } | null | undefined;
export type RefundFn = (orchestrator: unknown, taskId: string) => RefundResult | Promise<RefundResult>;
export type StatusFn = (
  taskId: string,
) => Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>;

type SweeperStore = Pick<TaskStore, 'updateTask' | 'listExpired' | 'markRefundAttempted'>;
type TaskLike = Record<string, unknown> & { task_id: string };

export interface RefundReport {
  task_id: string;
  outcome: 'refused' | 'unreadable' | 'refunded' | 'retry_scheduled' | 'dead_letter';
  reason?: string;
  hash?: string | null;
  attempts?: number;
  error?: string;
}

/** Why this task must NOT be refunded, or null if it may be. */
export function refundAuthorisation(task: Record<string, unknown>, now: number = nowSeconds()): string | null {
  if (task.refund_hold) {
    const reason = pyStrip(String(task.refund_hold_reason || 'no reason recorded'));
    return `refund hold is set: ${reason}`;
  }
  const status = pyStrip(String(task.status || ''));
  if (['refunded', 'settled', 'complete', 'refund_failed', STATUS_ENTRY_UNREADABLE].includes(status)) {
    return `terminal status ${pyStrRepr(status)}`;
  }
  if (Math.trunc(Number(task.settled || 0))) return 'task is marked settled: the money went to the agent';
  if (Math.trunc(Number(task.refunded || 0))) return 'task is already marked refunded';
  const escrowTx = pyStrip(String(task.escrow_tx || ''));
  if (escrowTx.length !== TX_HASH_LENGTH) {
    return escrowTx
      ? `escrow_tx is not a transaction hash (${escrowTx.length} chars)`
      : 'no escrow transaction on the row, so no funds were ever locked';
  }
  const deadline = Number(task.deadline_unix || 0);
  if (deadline <= 0) return 'no deadline recorded: nothing has expired';
  if (deadline >= now) return `deadline has not passed (${Math.trunc(deadline - now)}s remaining)`;
  return null;
}

async function recordFailure(
  store: SweeperStore,
  taskId: string,
  attempts: number,
  maxAttempts: number,
  error: string,
): Promise<RefundReport> {
  const newAttempts = attempts + 1;
  const fields: Record<string, unknown> = { refund_attempts: newAttempts, refund_last_error: error.slice(0, 500) };
  if (newAttempts >= maxAttempts) fields.status = 'refund_failed';
  await store.updateTask(taskId, fields);
  return {
    task_id: taskId,
    outcome: newAttempts >= maxAttempts ? 'dead_letter' : 'retry_scheduled',
    attempts: newAttempts,
    error,
  };
}

/** Attempt one refund and reconcile the row. Never throws for per-task failures. */
export async function processOneRefund(
  orchestrator: unknown,
  task: TaskLike,
  store: SweeperStore,
  options: { refundFn: RefundFn; statusFn: StatusFn; maxAttempts?: number; reason?: string },
): Promise<RefundReport> {
  const { refundFn, statusFn, maxAttempts = MAX_REFUND_ATTEMPTS, reason = REASON_DEADLINE_EXPIRED } = options;
  const taskId = task.task_id;
  const attempts = Math.trunc(Number(task.refund_attempts || 0));
  const blocked = refundAuthorisation(task);
  if (blocked !== null) return { task_id: taskId, outcome: OUTCOME_REFUSED, reason: blocked, hash: null };

  const readStatus = async () => statusFn(taskId);
  const unknown = (error: unknown) => ({ status: 'unknown', error: `status_fn: ${errorMessage(error)}` });
  const chainStatus: Record<string, unknown> = (await readStatus().catch(unknown)) || {};
  if (chainStatus.status === 'not_found') {
    await store.updateTask(taskId, {
      status: STATUS_ENTRY_UNREADABLE,
      refund_last_error:
        'escrow entry not readable on-chain: resolved out-of-band, or evicted when its TTL expired. ' +
        'Funds may still be held by the contract. Needs manual reconciliation.',
      refund_reason: REASON_RECONCILED_GONE,
    });
    return { task_id: taskId, outcome: 'unreadable', reason: REASON_RECONCILED_GONE, hash: null };
  }

  const refund = async () => refundFn(orchestrator, taskId);
  const result = (await refund().catch((error: unknown) => errorWithType(error))) || {};
  if (typeof result === 'string') return recordFailure(store, taskId, attempts, maxAttempts, result);
  const status = result.status;
  const txHash = result.hash || '';
  if (status === 'SUCCESS') {
    await store.updateTask(taskId, {
      refunded: 1,
      status: 'refunded',
      refund_tx_hash: txHash,
      refund_last_error: '',
      refund_reason: reason,
    });
    return { task_id: taskId, outcome: 'refunded', reason, hash: txHash };
  }
  const pyNone = (value: unknown) => (value === null || value === undefined ? 'None' : String(value));
  return recordFailure(
    store,
    taskId,
    attempts,
    maxAttempts,
    `status=${pyNone(status)} hash=${txHash} error=${pyNone(result.error)}`,
  );
}

export interface SweepResult {
  refunded: number;
  unreadable: number;
  refused: number;
  failed: number;
  dead_letter: number;
  skipped: number;
}

/**
 * One sweep cycle: stamps `refund_attempted_at` before each attempt (so a
 * crash is not retried inside the retry window) and caps the attempts per
 * cycle at `maxPerSweep`.
 */
export async function sweepExpiredRefunds(
  store: SweeperStore,
  orchestrator: unknown,
  options: {
    refundFn: RefundFn;
    statusFn: StatusFn;
    maxPerSweep?: number;
    retryIntervalSeconds?: number;
    maxAttempts?: number;
  },
): Promise<SweepResult> {
  const { refundFn, statusFn, maxPerSweep = 10, retryIntervalSeconds = 600, maxAttempts = MAX_REFUND_ATTEMPTS } = options;
  const eligible = await store.listExpired(retryIntervalSeconds);
  const toProcess = eligible.slice(0, Math.max(0, maxPerSweep));
  const result: SweepResult = {
    refunded: 0,
    unreadable: 0,
    refused: 0,
    failed: 0,
    dead_letter: 0,
    skipped: Math.max(0, eligible.length - maxPerSweep),
  };
  for (const task of toProcess) {
    if (refundAuthorisation(task) !== null) {
      result.refused += 1;
      continue;
    }
    await store.markRefundAttempted(task.task_id);
    const report = await processOneRefund(orchestrator, task, store, { refundFn, statusFn, maxAttempts });
    if (report.outcome === 'refunded') result.refunded += 1;
    else if (report.outcome === 'unreadable') result.unreadable += 1;
    else if (report.outcome === OUTCOME_REFUSED) result.refused += 1;
    else if (report.outcome === 'dead_letter') {
      result.dead_letter += 1;
      result.failed += 1;
    } else result.failed += 1;
  }
  return result;
}
