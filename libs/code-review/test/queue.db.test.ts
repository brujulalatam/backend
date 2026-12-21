import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AccessStore } from '@/access/access.store';
import { INTERRUPTED_MESSAGE, QueueService, backoffSeconds } from '@/queue/queue.service';
import { ReportsStore } from '@/reports/reports.store';
import { DeliveriesStore } from '@/webhooks/deliveries.store';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';
import { testConfig } from '@test/helpers';

describe.skipIf(!TEST_DATABASE_URL)('job queue (Postgres)', () => {
  let db: TestDatabase;
  let queue: QueueService;

  beforeAll(async () => {
    db = await testDatabase();
    queue = new QueueService(db.pool);
    await db.pool.query(`INSERT INTO code_review_installations (installation_id, account_login, trusted) VALUES (42, 'acme', true)`);
  });
  afterAll(async () => db?.close());
  beforeEach(async () => {
    await db.pool.query('TRUNCATE code_review_jobs, code_review_job_dedupe, code_review_deliveries, code_review_fixes, code_review_reports');
  });

  const expireLease = (id: string) => db.pool.query(`UPDATE code_review_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
  const makeDue = () => db.pool.query(`UPDATE code_review_jobs SET run_after = now() - interval '1 second' WHERE status = 'queued'`);
  const statusOf = async (id: string) => (await db.pool.query<{ status: string; attempts: number }>('SELECT status, attempts FROM code_review_jobs WHERE id = $1', [id])).rows[0];

  it('leases, heartbeats and completes a job once', async () => {
    const { id } = await queue.enqueue({ type: 'pr.review', payload: { n: 1 }, serialKey: 'acme/app#1' });
    const job = await queue.lease('worker-a');
    expect(job).toMatchObject({ id, type: 'pr.review', payload: { n: 1 }, attempts: 1, maxAttempts: 5, serialKey: 'acme/app#1' });
    expect(await queue.lease('worker-b')).toBeNull();
    expect(await queue.heartbeat(id, job!.leaseToken)).toMatch(/T/);
    expect(await queue.heartbeat(id, 'other-token')).toBeNull();
    expect(await queue.complete(id, job!.leaseToken)).toBe(true);
    // Idempotent for the same token, refused for another.
    expect(await queue.complete(id, job!.leaseToken)).toBe(true);
    expect(await queue.complete(id, 'other-token')).toBe(false);
    expect(await queue.heartbeat(id, job!.leaseToken)).toBeNull();
  });

  it('runs the jobs of one pull request one at a time, in order', async () => {
    const first = await queue.enqueue({ type: 'pr.review', payload: {}, serialKey: 'acme/app#1' });
    const second = await queue.enqueue({ type: 'pr.mention', payload: {}, serialKey: 'acme/app#1' });
    const other = await queue.enqueue({ type: 'pr.review', payload: {}, serialKey: 'acme/app#2' });
    const a = await queue.lease('w');
    const b = await queue.lease('w');
    expect([a?.id, b?.id]).toEqual([first.id, other.id]);
    expect(await queue.lease('w')).toBeNull();
    await queue.complete(a!.id, a!.leaseToken);
    expect((await queue.lease('w'))?.id).toBe(second.id);
  });

  it('never leases one job twice when workers race', async () => {
    for (let index = 0; index < 20; index += 1) await queue.enqueue({ type: 't', payload: { index } });
    const leased = await Promise.all(Array.from({ length: 30 }, (_, index) => queue.lease(`w${index}`)));
    const ids = leased.filter((job) => job !== null).map((job) => job.id);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
  });

  it('coalesces queued jobs with the same tag and debounces them', async () => {
    const a = await queue.enqueue({ type: 'pr.ci', payload: { v: 1 }, serialKey: 'acme/app#3', coalesce: 'ci', delayMs: 30_000, debounce: true });
    const before = (await db.pool.query<{ run_after: Date }>('SELECT run_after FROM code_review_jobs WHERE id = $1', [a.id])).rows[0]!.run_after;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const b = await queue.enqueue({ type: 'pr.ci', payload: { v: 2 }, serialKey: 'acme/app#3', coalesce: 'ci', delayMs: 30_000, debounce: true });
    expect(b).toEqual({ id: a.id, coalesced: true, duplicate: false });
    const row = (await db.pool.query<{ payload: unknown; run_after: Date }>('SELECT payload, run_after FROM code_review_jobs WHERE id = $1', [a.id])).rows[0]!;
    expect(row.payload).toEqual({ v: 2 });
    expect(row.run_after.getTime()).toBeGreaterThan(before.getTime());
    expect(await queue.lease('w')).toBeNull();
    // Another pull request's tag is another job.
    expect((await queue.enqueue({ type: 'pr.ci', payload: {}, serialKey: 'acme/app#4', coalesce: 'ci' })).coalesced).toBe(false);
  });

  it('queues a new job when the coalesced one is already running', async () => {
    const a = await queue.enqueue({ type: 'pr.review', payload: {}, serialKey: 'acme/app#5', coalesce: 'review' });
    const running = await queue.lease('w');
    const b = await queue.enqueue({ type: 'pr.review', payload: {}, serialKey: 'acme/app#5', coalesce: 'review' });
    expect(b.id).not.toBe(a.id);
    // The running one fails with a retry: the newer queued job replaces it.
    expect(await queue.fail(running!.id, running!.leaseToken, 'boom', true)).toEqual({ status: 'superseded', runAfter: null });
    expect((await queue.lease('w'))?.id).toBe(b.id);
  });

  it('drops a resent job with the same dedupe key', async () => {
    const first = await queue.enqueue({ type: 'pr.review', payload: {}, serialKey: 'acme/app#6', dedupeKey: 'd1|pr.review' });
    const again = await queue.enqueue({ type: 'pr.review', payload: {}, serialKey: 'acme/app#6', dedupeKey: 'd1|pr.review' });
    expect(again).toEqual({ id: first.id, coalesced: false, duplicate: true });
    expect((await db.pool.query('SELECT 1 FROM code_review_jobs')).rowCount).toBe(1);
  });

  it('retries with a backoff and dead-letters after the last attempt', async () => {
    const { id } = await queue.enqueue({ type: 'pr.review', payload: {}, maxAttempts: 2 });
    const first = await queue.lease('w');
    const retry = await queue.fail(id, first!.leaseToken, 'network down', true);
    expect(retry?.status).toBe('queued');
    expect(new Date(retry!.runAfter!).getTime()).toBeGreaterThan(Date.now() + 20_000);
    expect(await queue.lease('w')).toBeNull();
    await makeDue();
    const second = await queue.lease('w');
    expect(second?.attempts).toBe(2);
    expect((await queue.fail(id, second!.leaseToken, 'network down', true))?.status).toBe('dead');
    expect(await statusOf(id)).toEqual({ status: 'dead', attempts: 2 });
    // A stale worker reporting again is told the lease is gone, without changing anything.
    expect(await queue.fail(id, first!.leaseToken, 'late', true)).toBeNull();
  });

  it('dead-letters at once when a retry cannot help', async () => {
    const { id } = await queue.enqueue({ type: 'pr.review', payload: {} });
    const job = await queue.lease('w');
    expect((await queue.fail(id, job!.leaseToken, 'bug', false))?.status).toBe('dead');
  });

  it('puts jobs of a vanished worker back in the queue', async () => {
    const { id } = await queue.enqueue({ type: 'pr.review', payload: {}, serialKey: 'acme/app#7' });
    const job = await queue.lease('w');
    await expireLease(id);
    expect(await queue.reapExpired()).toBe(1);
    expect(await statusOf(id)).toEqual({ status: 'queued', attempts: 1 });
    expect(await queue.heartbeat(id, job!.leaseToken)).toBeNull();
    await makeDue();
    expect((await queue.lease('w'))?.attempts).toBe(2);
  });

  it('gives a job back without counting the attempt', async () => {
    const { id } = await queue.enqueue({ type: 'pr.review', payload: {} });
    const job = await queue.lease('w');
    await queue.release(id, job!.leaseToken);
    expect(await statusOf(id)).toEqual({ status: 'queued', attempts: 0 });
  });

  it('fails the report of a project review whose worker vanished', async () => {
    const reports = new ReportsStore(db.pool);
    const { report } = await reports.createUnlessActive(
      { owner: 'Acme', repo: 'App', branch: 'main', requestedBy: 'ana', language: 'en', installationId: 42 },
      async (fresh, client) => {
        await queue.enqueue({ type: 'repo.project', serialKey: 'project:acme/app', maxAttempts: 1, payload: { installationId: 42, reportId: fresh.id } }, client);
      },
    );
    const job = await queue.lease('w');
    await expireLease(job!.id);
    await queue.reapExpired();
    expect(await statusOf(job!.id)).toMatchObject({ status: 'dead' });
    const failed = (await reports.get(report.id))!.report;
    expect(failed).toMatchObject({ status: 'failed', error: INTERRUPTED_MESSAGE, progress: null });
    expect(failed.finishedAt).toMatch(/Z$/);
  });

  it('backs off up to 15 minutes', () => {
    expect([1, 2, 3, 10].map(backoffSeconds)).toEqual([30, 60, 120, 900]);
  });

  it('stores each GitHub delivery once', async () => {
    const deliveries = new DeliveriesStore(db.pool, queue, new AccessStore(db.pool, testConfig()));
    const delivery = { id: 'abc-1', event: 'pull_request', payload: { action: 'opened', repository: { full_name: 'Acme/App' }, installation: { id: 42 } } };
    const first = await deliveries.receive(delivery);
    expect(first.status).toBe('queued');
    expect(await deliveries.receive(delivery)).toEqual({ status: 'duplicate' });
    expect(await deliveries.receive({ id: 'abc-2', event: 'star', payload: { action: 'created' } })).toEqual({ status: 'ignored' });
    const jobs = await db.pool.query<{ type: string; serial_key: string; payload: { deliveryId: string } }>('SELECT type, serial_key, payload FROM code_review_jobs');
    expect(jobs.rows).toHaveLength(1);
    expect(jobs.rows[0]).toMatchObject({ type: 'github.event', serial_key: 'event:acme/app', payload: { deliveryId: 'abc-1' } });
    const stored = await db.pool.query('SELECT delivery_id FROM code_review_deliveries ORDER BY delivery_id');
    expect(stored.rows.map((row: { delivery_id: string }) => row.delivery_id)).toEqual(['abc-1', 'abc-2']);
  });

  it('stores a delivery once when GitHub resends it concurrently', async () => {
    const deliveries = new DeliveriesStore(db.pool, queue, new AccessStore(db.pool, testConfig()));
    const delivery = { id: 'race-1', event: 'pull_request', payload: { action: 'synchronize', repository: { full_name: 'acme/app' }, installation: { id: 42 } } };
    const outcomes = await Promise.all([deliveries.receive(delivery), deliveries.receive(delivery), deliveries.receive(delivery)]);
    expect(outcomes.filter((outcome) => outcome.status === 'queued')).toHaveLength(1);
    expect((await db.pool.query('SELECT 1 FROM code_review_jobs')).rowCount).toBe(1);
  });
});
