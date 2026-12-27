import { nowSeconds, pyStr, pyTruthy } from '@/marketplace/common/py';
import { formatOutput } from '@/marketplace/output/format';
import type { TaskRecord } from '@/marketplace/store/task-records';
import type { Hire, SettlementStatus } from '@/modules/hires/hires.interfaces';

/** What the agent wrote, as it wrote it, or null when there is nothing yet. */
export function finalResponse(task: TaskRecord): string | null {
  const { result } = task;
  const written = result && typeof result === 'object' && !Array.isArray(result) ? (result as Record<string, unknown>).final_response : result;
  return pyTruthy(written) ? pyStr(written) : null;
}

export function settlementStatusOf(task: Record<string, unknown>): SettlementStatus {
  if (pyTruthy(task.settled)) return 'settled';
  if (pyTruthy(task.refunded)) return 'refunded';
  return task.escrow_tx && nowSeconds() >= Number(task.deadline_unix ?? 0) ? 'expired' : 'pending';
}

export function hireOf(task: TaskRecord): Hire {
  const written = finalResponse(task);
  return {
    task_id: task.task_id,
    agent: String(task.agent_handle ?? ''),
    task: String(task.task ?? ''),
    status: String(task.status),
    output: written && String(formatOutput(written)),
    escrow_tx: task.escrow_tx ? String(task.escrow_tx) : null,
    deadline_unix: Number(task.deadline_unix ?? 0),
    settlement_status: settlementStatusOf(task),
  };
}
