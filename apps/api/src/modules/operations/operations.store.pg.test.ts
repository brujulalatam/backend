import { runMigrations } from '@brujula/database';
import type { OperationEntry } from '@brujula/http';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { operationsMigrations } from '@/modules/operations/operations.migrations';
import { OperationsStore } from '@/modules/operations/operations.store';

/** The record of operations on a real Postgres, when `MARKETPLACE_TEST_PG_URL` names a throwaway database. */
const realUrl = process.env.MARKETPLACE_TEST_PG_URL;
const DAY = 86_400_000;

describe.skipIf(!realUrl)('OperationsStore on a real Postgres', () => {
  const run = `run-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const page = { limit: 50, offset: 0 };
  let pool: pg.Pool;
  let store: OperationsStore;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: realUrl });
    await runMigrations(pool, [operationsMigrations]);
    await runMigrations(pool, [operationsMigrations]);
    store = new OperationsStore(pool);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM api_operations WHERE request_id LIKE $1', [`${run}%`]);
    await pool.end();
  });

  const entry = (name: string, fields: Partial<OperationEntry> = {}): OperationEntry => ({
    requestId: `${run}-${name}`,
    operation: `${run}.read`,
    method: 'GET',
    caller: { kind: 'wallet', id: run },
    target: null,
    status: 200,
    code: 'ok',
    durationMs: 10.4,
    at: new Date(),
    ...fields,
  });
  const names = (items: { request_id: string }[]) => items.map(({ request_id }) => request_id.slice(run.length + 1));

  it('writes many at once and finds them', async () => {
    const now = Date.now();
    await store.insert([
      entry('first', { at: new Date(now - 2_000) }),
      entry('failed', { status: 409, code: 'wrong_state', target: `${run}-target`, durationMs: 30, at: new Date(now - 1_000) }),
      entry('write', { operation: `${run}.create`, method: 'POST', status: 201, code: 'created', caller: null, at: new Date(now) }),
    ]);

    const all = await store.list({ ...page, caller: run });
    expect(all.total).toBe(2);
    expect(names(all.items)).toEqual(['failed', 'first']);
    expect(all.items[1]).toMatchObject({ method: 'GET', caller: { kind: 'wallet', id: run }, target: null, status: 200, duration_ms: 10 });
    expect(await store.get(all.items[0]!.id)).toEqual(all.items[0]);
    expect(await store.get('0')).toBeNull();

    expect(names((await store.list({ ...page, operation: `${run}.create` })).items)).toEqual(['write']);
    expect((await store.list({ ...page, operation: `${run}.create` })).items[0]!.caller).toBeNull();
    expect(names((await store.list({ ...page, caller: run, failed: true })).items)).toEqual(['failed']);
    expect(names((await store.list({ ...page, caller: run, failed: false })).items)).toEqual(['first']);
    expect(names((await store.list({ ...page, target: `${run}-target`, code: 'wrong_state' })).items)).toEqual(['failed']);
    expect(names((await store.list({ ...page, caller: run, since: new Date(now - 1_500).toISOString() })).items)).toEqual(['failed']);
    expect(names((await store.list({ ...page, caller: run, until: new Date(now - 1_500).toISOString() })).items)).toEqual(['first']);
    expect(await store.list({ limit: 1, offset: 1, caller: run })).toMatchObject({ total: 2, items: [{ request_id: `${run}-first` }] });

    expect(await store.summary({ caller: run })).toEqual([
      { operation: `${run}.read`, calls: 2, failed: 1, average_ms: 20, slowest_ms: 30, last_at: all.items[0]!.at },
    ]);
  });

  it('keeps what changed something for longer than what was only read', async () => {
    const old = (days: number) => new Date(Date.now() - days * DAY);
    await store.insert([
      entry('old-read', { at: old(8), operation: `${run}.old` }),
      entry('old-write', { at: old(8), method: 'POST', operation: `${run}.old` }),
      entry('older-write', { at: old(91), method: 'POST', operation: `${run}.old` }),
    ]);
    expect(await store.prune(7, 90)).toBeGreaterThanOrEqual(2);
    expect(names((await store.list({ ...page, operation: `${run}.old` })).items)).toEqual(['old-write']);
  });
});
