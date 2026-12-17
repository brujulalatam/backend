// Ports agent/tests/test_task_store.py (TaskStore on SQLite) to the TypeScript
// TaskStore on pg-mem.
import type { Pool } from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';
import { nowSeconds } from '@/marketplace/common/py';
import { TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';
import { ids, reopenableMemDb } from '@test/marketplace/store/store-helpers';

let pool: Pool;
let store: TaskStore;

beforeEach(() => {
  pool = memPool();
  store = new TaskStore(pool);
});

describe('TestCreateAndGetTask', () => {
  it('test_create_and_get', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GABC', taskText: 'hello', status: 'pending' });
    const task = await store.getTask('t1');
    expect(task).not.toBeNull();
    expect(task!.task_id).toBe('t1');
    expect(task!.wallet_address).toBe('GABC');
    expect(task!.task_text).toBe('hello');
    expect(task!.status).toBe('pending');
  });

  it('test_get_nonexistent_returns_none', async () => {
    expect(await store.getTask('nope')).toBeNull();
  });

  it('test_create_with_all_fields', async () => {
    await store.createTask({
      taskId: 't2',
      walletAddress: 'GXYZ',
      agentHandle: 'agent-1',
      taskText: 'research AI',
      escrowTx: 'tx_abc',
      deadlineUnix: 9999999999,
      status: 'running',
    });
    const task = await store.getTask('t2');
    expect(task!.agent_handle).toBe('agent-1');
    expect(task!.escrow_tx).toBe('tx_abc');
    expect(task!.deadline_unix).toBe(9999999999);
  });

  // SQLite-only: the SQLite branch raised IntegrityError on a duplicate
  // primary key. The PostgreSQL branch (task_store.py `_execute`, which the TS
  // store ports) appends `ON CONFLICT DO NOTHING` to every INSERT, so on
  // Postgres the Python store did not raise either.
  it.skip('test_duplicate_task_id_raises (SQLite-only)', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GA' });
    await expect(store.createTask({ taskId: 't1', walletAddress: 'GB' })).rejects.toThrow();
  });

  it('test_duplicate_task_id_raises, Postgres branch: the duplicate is a no-op that keeps the first row', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GA' });
    await store.createTask({ taskId: 't1', walletAddress: 'GB' });
    expect((await store.getTask('t1'))!.wallet_address).toBe('GA');
  });
});

describe('TestGetTaskWithWallet', () => {
  it('test_correct_wallet_returns_task', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GABC' });
    expect(await store.getTask('t1', 'GABC')).not.toBeNull();
  });

  it('test_wrong_wallet_returns_none', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GABC' });
    expect(await store.getTask('t1', 'GXYZ')).toBeNull();
  });

  it('test_no_wallet_filter_returns_task', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GABC' });
    expect(await store.getTask('t1')).not.toBeNull();
  });
});

describe('TestUpdateTask', () => {
  it('test_update_status', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GA' });
    await store.updateTask('t1', { status: 'complete' });
    expect((await store.getTask('t1'))!.status).toBe('complete');
  });

  it('test_update_result_json', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GA' });
    await store.updateTask('t1', { result_json: '{"output": "hello"}' });
    expect((await store.getTask('t1'))!.result_json).toBe('{"output": "hello"}');
  });

  it('test_update_settled', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GA' });
    await store.updateTask('t1', { settled: true });
    expect((await store.getTask('t1'))!.settled).toBe(1);
  });

  it('test_update_refunded', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GA' });
    await store.updateTask('t1', { refunded: true });
    expect((await store.getTask('t1'))!.refunded).toBe(1);
  });

  it('test_update_nonexistent_is_noop', async () => {
    await expect(store.updateTask('nope', { status: 'complete' })).resolves.toBeUndefined();
  });
});

describe('TestListExpired', () => {
  it('test_lists_expired_unsettled', async () => {
    const now = nowSeconds();
    await store.createTask({ taskId: 't1', walletAddress: 'GA', deadlineUnix: Math.trunc(now - 100), status: 'pending' });
    await store.createTask({ taskId: 't2', walletAddress: 'GA', deadlineUnix: Math.trunc(now + 1000), status: 'pending' });

    const expired = ids(await store.listExpired());
    expect(expired).toContain('t1');
    expect(expired).not.toContain('t2');
  });

  it('test_does_not_list_settled', async () => {
    const now = nowSeconds();
    await store.createTask({ taskId: 't1', walletAddress: 'GA', deadlineUnix: Math.trunc(now - 100), status: 'pending' });
    await store.updateTask('t1', { settled: true });

    expect(await store.listExpired()).toHaveLength(0);
  });

  it('test_does_not_list_refunded', async () => {
    const now = nowSeconds();
    await store.createTask({ taskId: 't1', walletAddress: 'GA', deadlineUnix: Math.trunc(now - 100), status: 'pending' });
    await store.updateTask('t1', { refunded: true });

    expect(await store.listExpired()).toHaveLength(0);
  });

  it('test_does_not_list_complete', async () => {
    const now = nowSeconds();
    await store.createTask({ taskId: 't1', walletAddress: 'GA', deadlineUnix: Math.trunc(now - 100), status: 'complete' });

    expect(await store.listExpired()).toHaveLength(0);
  });
});

describe('TestCleanup', () => {
  it('test_cleanup_old_tasks', async () => {
    await store.createTask({ taskId: 't1', walletAddress: 'GA' });
    await pool.query('UPDATE tasks SET created_at = $1', [nowSeconds() - 100000]);

    await store.createTask({ taskId: 't2', walletAddress: 'GA' });

    await store.cleanup(1000);

    expect(await store.getTask('t1')).toBeNull();
    expect(await store.getTask('t2')).not.toBeNull();
  });
});

describe('TestNonces', () => {
  it('test_fresh_nonce_returns_true', async () => {
    expect(await store.checkNonce('nonce1')).toBe(true);
  });

  it('test_replay_nonce_returns_false', async () => {
    await store.recordNonce('nonce1');
    expect(await store.checkNonce('nonce1')).toBe(false);
  });

  it('test_different_nonces_are_independent', async () => {
    await store.recordNonce('nonce1');
    expect(await store.checkNonce('nonce2')).toBe(true);
  });

  it('test_cleanup_nonces', async () => {
    await store.recordNonce('old_nonce');
    await pool.query('UPDATE nonces SET seen_at = $1', [nowSeconds() - 1000]);

    await store.recordNonce('new_nonce');
    await store.cleanupNonces(500);

    expect(await store.checkNonce('old_nonce')).toBe(true); // past TTL, reusable
    expect(await store.checkNonce('new_nonce')).toBe(false); // still within TTL
  });
});

// The Python tests closed the SQLite connection and opened the file again.
// Here: end one pool and open another on the same database.
describe('TestNonceSurvivesReconnect', () => {
  it('test_nonce_persists_across_connections', async () => {
    const db = reopenableMemDb();
    const p1 = db.connect();
    await new TaskStore(p1).recordNonce('replay_me');
    await p1.end();

    const p2 = db.connect();
    expect(await new TaskStore(p2).checkNonce('replay_me')).toBe(false);
    await p2.end();
  });
});

describe('TestTaskSurvivesReconnect', () => {
  it('test_task_persists_across_connections', async () => {
    const db = reopenableMemDb();
    const p1 = db.connect();
    await new TaskStore(p1).createTask({ taskId: 't1', walletAddress: 'GA', taskText: 'survive' });
    await p1.end();

    const p2 = db.connect();
    const task = await new TaskStore(p2).getTask('t1');
    expect(task).not.toBeNull();
    expect(task!.task_text).toBe('survive');
    await p2.end();
  });
});

describe('TestConcurrentWrites', () => {
  it('test_threaded_writes_dont_corrupt', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        store.createTask({ taskId: `t${i}`, walletAddress: 'GA', taskText: `task-t${i}` }),
      ),
    );

    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(0);
    for (let i = 0; i < 20; i++) expect(await store.getTask(`t${i}`)).not.toBeNull();
  });
});
