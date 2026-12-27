import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StateStore } from '@/bot/state.store';
import type { PullStatus } from '@/types';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';

describe.skipIf(!TEST_DATABASE_URL)('state of the bot (Postgres)', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await testDatabase();
  });
  afterAll(async () => db?.close());

  it('saves routing memory with optimistic revisions', async () => {
    const state = new StateStore(db.pool);
    expect(await state.getRouting('acme/app|review')).toEqual({ stats: null, revision: 0 });
    expect(await state.putRouting('acme/app|review', { history: {} }, 0)).toBe(true);
    expect(await state.putRouting('acme/app|review', { history: { x: 1 } }, 0)).toBe(false);
    expect(await state.putRouting('acme/app|review', { history: { x: 2 } }, 1)).toBe(true);
    expect(await state.getRouting('acme/app|review')).toEqual({ stats: { history: { x: 2 } }, revision: 2 });
  });

  it('adds spend atomically', async () => {
    const state = new StateStore(db.pool);
    await Promise.all(Array.from({ length: 10 }, () => state.addSpend(0.25)));
    const today = await state.spendToday();
    expect(today.spentUsd).toBeCloseTo(2.5);
    expect(today.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('lets one claimer win a throttle per interval', async () => {
    const state = new StateStore(db.pool);
    const claims = await Promise.all([state.claimThrottle('branch-sweep:acme/app', 60_000), state.claimThrottle('branch-sweep:acme/app', 60_000)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await state.releaseThrottle('branch-sweep:acme/app');
    expect(await state.claimThrottle('branch-sweep:acme/app', 60_000)).toBe(true);
  });

  it('keeps the latest status per pull request', async () => {
    const state = new StateStore(db.pool);
    const status = { owner: 'Acme', repo: 'App', number: 3, openFindings: { critical: 0, major: 1, minor: 0, nit: 0 }, updatedAt: 'x' } as PullStatus;
    await state.putPullStatus(status);
    await state.putPullStatus({ ...status, updatedAt: 'y' });
    const map = await state.pullStatuses('acme', 'app', [3, 4]);
    expect(map.get(3)?.updatedAt).toBe('y');
    expect(map.has(4)).toBe(false);
  });

  it('remembers the slug the workers report', async () => {
    const state = new StateStore(db.pool);
    await state.workerHeartbeat({ worker: 'host-1', appSlug: 'lyzard-dev', model: 'm', ledger: 'testnet', concurrency: 2, running: 0, startedAt: 'x', version: '0.1.0' });
    expect(await state.latestAppSlug()).toBe('lyzard-dev');
    expect((await state.workers())[0]?.worker).toBe('host-1');
  });
});
