// Ports agent/tests/test_load_task_wallet_binding.py: server.py `_load_task`
// (TaskRecords.load in the port) must not let an authenticated caller read an
// unbound (empty-wallet) task. The unauthenticated path (no wallet) still
// serves it, as dev mode intends.
import { beforeEach, describe, expect, it } from 'vitest';
import { TaskRecords } from '@/marketplace/store/task-records';
import { TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';

let store: TaskStore;
let records: TaskRecords;

beforeEach(() => {
  store = new TaskStore(memPool());
  records = new TaskRecords(store);
});

function createTask(taskId: string, walletAddress: string) {
  return store.createTask({
    taskId,
    walletAddress,
    agentHandle: 'research',
    taskText: 'x',
    escrowTx: '',
    deadlineUnix: 0,
  });
}

describe('TestEmptyWalletNoLongerBypassable', () => {
  it('test_authed_caller_cannot_access_empty_wallet_task', async () => {
    await createTask('task-empty', ''); // unbound
    const result = await records.load('task-empty', 'GATTACKER000');
    expect(
      result,
      'Empty-wallet task must NOT be accessible to any authenticated caller. Pre-fix this returned the row.',
    ).toBeNull();
  });

  it('test_unauth_caller_can_still_access_empty_wallet_task', async () => {
    await createTask('task-empty-2', '');
    const result = await records.load('task-empty-2', null);
    expect(result).not.toBeNull();
    expect(result!.task_id).toBe('task-empty-2');
  });
});

describe('TestBoundTaskExactMatch', () => {
  it('test_bound_task_returned_for_owner', async () => {
    await createTask('task-bound', 'GOWNER000');
    expect(await records.load('task-bound', 'GOWNER000')).not.toBeNull();
  });

  it('test_bound_task_rejected_for_different_wallet', async () => {
    await createTask('task-bound-2', 'GOWNER000');
    expect(await records.load('task-bound-2', 'GATTACKER000')).toBeNull();
  });
});

describe('TestMissing', () => {
  it('test_nonexistent_task_returns_none', async () => {
    expect(await records.load('ghost')).toBeNull();
    expect(await records.load('ghost', 'G')).toBeNull();
  });
});
