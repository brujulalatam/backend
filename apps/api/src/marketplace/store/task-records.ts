import { Injectable } from '@nestjs/common';
import { pyJsonDumps } from '@/marketplace/common/py';
import { TaskStore } from '@/marketplace/store/task-store';

/**
 * The server-level view of a task: database columns plus the JSON extras in
 * `result_json`, merged into one object. Port of `_save_task`, `_load_task`
 * and `_update_task` from the original `server.py`.
 */
export type TaskRecord = Record<string, unknown> & { task_id: string };

const TASK_STORE_COLUMNS = new Set([
  'task_id',
  'wallet_address',
  'agent_handle',
  'task_text',
  'escrow_tx',
  'deadline_unix',
  'status',
  'result_json',
  'created_at',
  'settled',
  'refunded',
]);

/** Fields `_update_task` writes to columns; everything else is merged into `result_json`. */
const DB_NATIVE = new Set(['status', 'settled', 'refunded', 'escrow_tx', 'agent_handle', 'deadline_unix']);

function parseExtras(blob: unknown): Record<string, unknown> | null {
  if (typeof blob !== 'string' || !blob) return null;
  try {
    const parsed: unknown = JSON.parse(blob);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A new task was saved under an id that is already taken. */
export class TaskConflictError extends Error {
  constructor(readonly taskId: string) {
    super(`task id already in use: ${taskId}`);
  }
}

@Injectable()
export class TaskRecords {
  constructor(private readonly store: TaskStore) {}

  /**
   * Create a task from an arbitrary object; keys that are not columns go to
   * `result_json`. Insert-only: when the id is already taken it throws
   * `TaskConflictError` and leaves the existing task untouched. (The original
   * inserted with ON CONFLICT DO NOTHING and then rewrote `result_json`
   * anyway, so a second save with someone else's id replaced their extras.)
   */
  async save(taskId: string, data: Record<string, unknown>): Promise<TaskRecord | null> {
    const extras: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) if (!TASK_STORE_COLUMNS.has(key)) extras[key] = value;
    const taskText = 'task' in data ? data.task : 'task_text' in data ? data.task_text : '';
    const inserted = await this.store.insertTask({
      taskId,
      walletAddress: (data.wallet_address as string | undefined) ?? '',
      agentHandle: (data.agent_handle as string | undefined) ?? '',
      taskText: (taskText as string | null) ?? '',
      escrowTx: (data.escrow_tx as string | null | undefined) || '',
      deadlineUnix: (data.deadline_unix as number | undefined) ?? 0,
      status: (data.status as string | undefined) ?? 'pending',
    });
    if (!inserted) throw new TaskConflictError(taskId);
    if (Object.keys(extras).length) await this.store.updateTask(taskId, { result_json: pyJsonDumps(extras) });
    return this.load(taskId);
  }

  /**
   * Load a task with its extras unpacked. With a wallet, only a task bound to
   * exactly that wallet is returned (an unbound task is not readable by any
   * authenticated caller).
   */
  async load(taskId: string, walletAddress?: string | null): Promise<TaskRecord | null> {
    const row = walletAddress ? await this.store.getTask(taskId, walletAddress) : await this.store.getTask(taskId);
    if (!row) return null;
    const record: TaskRecord = { ...row };
    const blob = record.result_json;
    delete record.result_json;
    const extras = parseExtras(blob ?? '');
    if (extras) Object.assign(record, extras);
    if (!('task' in record) && 'task_text' in record) record.task = record.task_text;
    return record;
  }

  /** Update a task: column fields go to columns, everything else merges into `result_json`. */
  async update(taskId: string, fields: Record<string, unknown>): Promise<void> {
    const dbFields: Record<string, unknown> = {};
    const extraFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (DB_NATIVE.has(key)) dbFields[key] = value;
      else extraFields[key] = value;
    }
    if (Object.keys(dbFields).length) await this.store.updateTask(taskId, dbFields);
    if (Object.keys(extraFields).length) {
      const row = await this.store.getTask(taskId);
      if (row) {
        const existing = parseExtras(row.result_json ?? '') ?? {};
        Object.assign(existing, extraFields);
        await this.store.updateTask(taskId, { result_json: pyJsonDumps(existing) });
      }
    }
  }
}
