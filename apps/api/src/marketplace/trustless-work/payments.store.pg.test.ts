import { runMigrations } from '@brujula/database';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { marketplaceMigrations } from '@/marketplace/migrations';
import { type NewPayment, PaymentsStore } from '@/marketplace/trustless-work/payments.store';

/** The payments SQL on a real Postgres, when `MARKETPLACE_TEST_PG_URL` names a throwaway database. */
const realUrl = process.env.MARKETPLACE_TEST_PG_URL;

describe.skipIf(!realUrl)('PaymentsStore on a real Postgres', () => {
  const run = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const client = `GCLIENT-${run}`;
  let pool: pg.Pool;
  let store: PaymentsStore;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: realUrl });
    await runMigrations(pool, [marketplaceMigrations]);
    store = new PaymentsStore(pool);
  });
  afterAll(() => pool.end());

  const row = (name: string, overrides: Partial<NewPayment> = {}): NewPayment => ({
    id: `pay-${run}-${name}`,
    client,
    handle: 'research-agent',
    task_text: 'Compare three providers',
    amount: '1000000',
    service_provider: 'GPROVIDER',
    receiver: 'GPAYOUT',
    resolver: 'GRESOLVER',
    platform: 'GPLATFORM',
    delivery_seconds: 3600,
    review_seconds: 86_400,
    created_at: 1_000,
    ...overrides,
  });

  it('creates, updates and lists a client’s payments, newest first', async () => {
    const created = await store.create(row('a'));
    expect(created).toMatchObject({ status: 'draft', work: 'waiting', contract_id: '', deadline: 0, created_at: 1_000 });
    await store.create(row('b', { created_at: 2_000 }));
    const updated = await store.update(created.id, { status: 'funded', deadline: 5_000 });
    expect(updated).toMatchObject({ status: 'funded', deadline: 5_000, work: 'waiting' });
    const { items, total } = await store.listForClient(client, { limit: 10, offset: 0 });
    expect(total).toBe(2);
    expect(items.map((payment) => payment.id)).toEqual([row('b').id, row('a').id]);
    expect(await store.listForClient(client, { limit: 1, offset: 1 })).toMatchObject({ total: 2, items: [{ id: row('a').id }] });
    expect(await store.listForClient(client, { limit: 10, offset: 0, status: 'funded' })).toMatchObject({ total: 1, items: [{ id: row('a').id }] });
  });

  it('hands the work to one caller only', async () => {
    const { id } = await store.create(row('work'));
    const claims = await Promise.all([1, 2, 3, 4].map(() => store.startWork(id)));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('keeps the ZIP byte for byte', async () => {
    const { id } = await store.create(row('zip'));
    expect(await store.deliverable(id)).toBeNull();
    const zip = Buffer.from([0x50, 0x4b, 0, 255, 128, 10, 13, 0]);
    await store.saveDeliverable(id, zip);
    expect((await store.deliverable(id))?.equals(zip)).toBe(true);
  });

  it('gives the keeper what it can move and nothing else', async () => {
    const make = async (name: string, patch: Parameters<PaymentsStore['update']>[1], created = 10_000) => {
      const { id } = await store.create(row(name, { created_at: created }));
      await store.update(id, patch);
      return id;
    };
    const wanted = [
      await make('funded', { status: 'funded' }),
      await make('refunding', { status: 'disputed', dispute_kind: 'deadline' }),
      await make('fresh', { status: 'deployed' }),
    ];
    const delivered = await make('delivered', { status: 'delivered' });
    const ignored = [
      await make('quality', { status: 'disputed', dispute_kind: 'quality' }),
      await make('released', { status: 'released' }),
      await make('abandoned', { status: 'deployed' }, 1),
      await make('draft', {}),
    ];
    const due = (await store.dueForKeeper(5_000, 1_000, false)).map((payment) => payment.id);
    expect(due).toEqual(expect.arrayContaining(wanted));
    for (const id of [...ignored, delivered]) expect(due).not.toContain(id);
    expect((await store.dueForKeeper(5_000, 1_000, true)).map((payment) => payment.id)).toEqual(expect.arrayContaining([...wanted, delivered]));
    const disputes = await store.listDisputes(true, { limit: 1_000, offset: 0 });
    expect(disputes.items.map((payment) => payment.id)).toContain(ignored[0]);
    expect(disputes.items.map((payment) => payment.id)).not.toContain(wanted[1]);
  });

  it('records each transaction once', async () => {
    const tx = { hash: `hash-${run}`, payment_id: row('a').id, step: 'fund', signer: client, created_at: 3 } as const;
    await store.addTx(tx);
    await store.markTx(tx.hash, 'success');
    await store.addTx(tx);
    expect(await store.txs(row('a').id)).toEqual([{ ...tx, status: 'success' }]);
  });
});
