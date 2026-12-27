import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueueService } from '@/queue/queue.service';
import { ReportsStore } from '@/reports/reports.store';
import type { ProjectReport } from '@/types';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';

describe.skipIf(!TEST_DATABASE_URL)('reports (Postgres)', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await testDatabase();
  });
  afterAll(async () => db?.close());

  it('starts one project review per repository and keeps finished reports unchanged', async () => {
    const reports = new ReportsStore(db.pool);
    const queue = new QueueService(db.pool);
    const input = { owner: 'Acme', repo: 'Lib', branch: 'main', requestedBy: 'ana', language: 'es' as const, installationId: 42 };
    const enqueue = async (fresh: ProjectReport, client: import('pg').PoolClient) => {
      await queue.enqueue({ type: 'repo.project', payload: { reportId: fresh.id, installationId: 42 } }, client);
    };
    const [a, b] = await Promise.all([reports.createUnlessActive(input, enqueue), reports.createUnlessActive(input, enqueue)]);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(a.report.id).toBe(b.report.id);

    const report = a.report;
    expect(await reports.save({ ...report, owner: 'Evil' }, null)).toBe('mismatch');
    expect(await reports.save({ ...report, status: 'running', requestedBy: 'mallory' }, null)).toBe('saved');
    expect((await reports.get(report.id))?.report.requestedBy).toBe('ana');
    expect(await reports.save({ ...report, status: 'done' }, 'ab'.repeat(32))).toBe('saved');
    expect((await reports.get(report.id))?.ledgerKey).toBe('ab'.repeat(32));
    expect(await reports.save({ ...report, status: 'failed' }, null)).toBe('finished');
    expect(await reports.save({ ...report, id: '20990101000000000-abcdef' }, null)).toBe('not-found');
    expect(await reports.getForRepo('acme', 'other', report.id)).toBeNull();
    expect((await reports.list('ACME', 'lib')).map((r) => r.id)).toEqual([report.id]);
  });
});
