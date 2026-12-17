import { describe, expect, it } from 'vitest';
import { TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';

describe('pg-mem smoke', () => {
  it('runs the store queries', async () => {
    const store = new TaskStore(memPool());
    await store.createTask({ taskId: 't1', walletAddress: 'GA', agentHandle: 'a', taskText: 'x', escrowTx: 'e'.repeat(64), deadlineUnix: 1 });
    expect(await store.getTask('t1')).toMatchObject({ task_id: 't1', deadline_unix: 1 });
    expect(await store.claimNonce('n1')).toBe(true);
    expect(await store.claimNonce('n1')).toBe(false);
    await store.upsertAccount('GA', 'n', 'e@x');
    await store.recordMint('GA');
    expect(await store.lastMintAt('GA')).toBeGreaterThan(0);
    await store.setWalletAddress('t1', 'GB');
    expect((await store.listWithEscrow(5)).length).toBe(1);
    expect(Array.isArray(await store.listExpired())).toBe(true);
    await store.holdRefund('t1', 'why');
    expect(await store.isRefundHeld('t1')).toBe(true);
    await store.cleanup(0);
    await store.cleanupNonces(0);
    expect(Array.isArray(await store.listFinanciallyOpen())).toBe(true);
  });
});
