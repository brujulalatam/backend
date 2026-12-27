import { runMigrations } from '@brujula/database';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { marketplaceMigrations } from '@/marketplace/migrations';
import { type EscrowState, EscrowV2Store } from '@/marketplace/store/escrow-v2-store';

/**
 * The v2 store's SQL on a real Postgres, when `MARKETPLACE_TEST_PG_URL` names a throwaway database (see
 * migrations.pg.test.ts). pg-mem cannot stand in here: it miscounts `ON CONFLICT DO NOTHING`, and does not run
 * `= ANY($n)` with an array parameter or round-trip BYTEA. Never point it at a database that matters.
 */
const realUrl = process.env.MARKETPLACE_TEST_PG_URL;
const pools: pg.Pool[] = [];
afterAll(async () => {
  for (const pool of pools) await pool.end();
});

let shared: pg.Pool | null = null;
async function open(): Promise<pg.Pool> {
  if (!shared) {
    shared = new pg.Pool({ connectionString: realUrl });
    pools.push(shared);
    await runMigrations(shared, [marketplaceMigrations]);
  }
  return shared;
}

function state(taskId: string, overrides: Partial<EscrowState> = {}): EscrowState {
  return {
    task_id: taskId,
    client: 'GCLIENT',
    arbiter: 'GARBITER',
    amount: '30000000',
    deadline: 1_000,
    review_window: 100,
    status: 'Funded',
    funded_at: 500,
    submitted_at: 0,
    disputed_at: 0,
    closed_at: 0,
    shares: [{ handle: 'researcher', amount: '30000000' }],
    evidence: {},
    owed: {},
    outcome: {},
    funded_tx: 'aa'.repeat(32),
    last_ledger: 10,
    ...overrides,
  };
}

describe.skipIf(!realUrl)('EscrowV2Store on a real Postgres', () => {
  const run = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const id = (name: string) => `v2-test-${run}-${name}`;

  it('stores each event once and returns a task’s events in ledger order', async () => {
    const store = new EscrowV2Store(await open());
    const event = (n: number, name: string) => ({
      event_id: `${run}-${n}`,
      contract_id: 'CESCROW',
      ledger: 100 + n,
      closed_at: 1_000 + n,
      tx_hash: 'bb'.repeat(32),
      name,
      task_id: id('events'),
      handle: 'researcher',
      body: { task_id: id('events'), amount: '5' },
    });
    expect(await store.insertEvent(event(2, 'EvidenceSubmitted'))).toBe(true);
    expect(await store.insertEvent(event(1, 'EscrowFunded'))).toBe(true);
    expect(await store.insertEvent(event(1, 'EscrowFunded'))).toBe(false);
    const events = await store.eventsForTask(id('events'));
    expect(events.map((e) => e.name)).toEqual(['EscrowFunded', 'EvidenceSubmitted']);
    expect(events[0]!.ledger).toBe(101);
    expect(events[0]!.body).toEqual({ task_id: id('events'), amount: '5' });
  });

  it('upserts states and finds the ones a time-out can close', async () => {
    const store = new EscrowV2Store(await open());
    await store.saveState(state(id('expired'), { deadline: 900 }));
    await store.saveState(state(id('reviewed'), { status: 'Submitted', submitted_at: 800, review_window: 100 }));
    await store.saveState(state(id('disputed'), { status: 'Disputed', disputed_at: 100 }));
    await store.saveState(state(id('fresh'), { deadline: 5_000 }));
    await store.saveState(state(id('closed'), { status: 'Released', deadline: 900, closed_at: 950 }));
    const due = (await store.dueForKeeper(1_000, 500, 100)).map((s) => s.task_id).filter((t) => t.includes(run));
    expect(due.sort()).toEqual([id('disputed'), id('expired'), id('reviewed')].sort());

    await store.saveState(state(id('fresh'), { status: 'Released', closed_at: 1_200, owed: { GPAYOUT: '7' } }));
    const fresh = await store.getState(id('fresh'));
    expect(fresh?.status).toBe('Released');
    expect(fresh?.owed).toEqual({ GPAYOUT: '7' });
    expect(fresh?.shares).toEqual([{ handle: 'researcher', amount: '30000000' }]);
    expect(typeof fresh?.last_ledger).toBe('number');
    expect((await store.withDebts(100)).map((s) => s.task_id)).toContain(id('fresh'));
    const listed = await store.listStates({ limit: 100, offset: 0, status: 'Released' });
    expect(listed.items.map((s) => s.task_id)).toEqual(expect.arrayContaining([id('fresh'), id('closed')]));
  });

  it('keeps the indexer cursor', async () => {
    const store = new EscrowV2Store(await open());
    await store.setCursor(`cursor-${run}`, 'abc', 10);
    await store.setCursor(`cursor-${run}`, 'def', 12);
    expect(await store.getCursor(`cursor-${run}`)).toEqual({ cursor: 'def', ledger: 12 });
  });

  it('moves a job only from the statuses it allows, once', async () => {
    const store = new EscrowV2Store(await open());
    expect(await store.saveJob({ task_id: id('job'), client: 'GCLIENT', task_text: 'Do it', handles: ['a', 'b'] })).toBe(true);
    expect(await store.saveJob({ task_id: id('job'), client: 'GOTHER', task_text: 'Again', handles: [] })).toBe(false);
    expect((await store.getJob(id('job')))?.handles).toEqual(['a', 'b']);
    expect(await store.moveJob(id('job'), ['awaiting_funding'], 'running')).toBe(true);
    expect(await store.moveJob(id('job'), ['awaiting_funding'], 'running')).toBe(false);
    expect((await store.getJob(id('job')))?.status).toBe('running');
  });

  it('stores a delivery with its ZIP bytes', async () => {
    const store = new EscrowV2Store(await open());
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
    await store.saveDelivery({
      task_id: id('delivery'),
      handle: 'researcher',
      evidence_hash: 'cc'.repeat(32),
      evidence_json: '{"format":"brujula-evidence/1"}',
      deliverable: zip,
      submit_tx: '',
    });
    await store.saveDelivery({
      task_id: id('delivery'),
      handle: 'researcher',
      evidence_hash: 'cc'.repeat(32),
      evidence_json: '{"format":"brujula-evidence/1"}',
      deliverable: zip,
      submit_tx: 'dd'.repeat(32),
    });
    const stored = await store.getDelivery(id('delivery'), 'researcher');
    expect(stored?.deliverable.equals(zip)).toBe(true);
    expect(stored?.submit_tx).toBe('dd'.repeat(32));
    expect(await store.deliveriesForTask(id('delivery'))).toHaveLength(1);
  });
});
