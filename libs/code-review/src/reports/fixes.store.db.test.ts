import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueueService } from '@/queue/queue.service';
import { FixesStore } from '@/reports/fixes.store';
import { ReportsStore } from '@/reports/reports.store';
import type { ProjectReport, ReportFix } from '@/types';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';

describe.skipIf(!TEST_DATABASE_URL)('fixes of a report (Postgres)', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await testDatabase();
  });
  afterAll(async () => db?.close());

  const finding = (id: string) => ({ id, path: 'a.ts', startLine: 1, endLine: 1, severity: 'minor' as const, category: 'bug', title: id, explanation: '', recommendation: '' });

  async function finishedReport(): Promise<ProjectReport> {
    const reports = new ReportsStore(db.pool);
    const input = { owner: 'Acme', repo: `Fixes${Math.random().toString(16).slice(2, 8)}`, branch: 'main', requestedBy: 'ana', language: 'es' as const, installationId: 42 };
    const { report } = await reports.createUnlessActive(input, async () => undefined);
    const result = { summary: '', architecture: '', strengths: [], risk: 'low' as const, findings: [finding('f1'), finding('f2'), finding('f3')], recommendations: [] };
    const done = { ...report, status: 'done' as const, result };
    expect(await reports.save(done, null)).toBe('saved');
    return done;
  }

  it('starts one fix per finding at a time and fixes all of them only once', async () => {
    const fixes = new FixesStore(db.pool);
    const queue = new QueueService(db.pool);
    const report = await finishedReport();
    const enqueue = async (fresh: ReportFix, client: import('pg').PoolClient) => {
      await queue.enqueue({ type: 'repo.fix', payload: { fixId: fresh.id, installationId: 42 } }, client);
    };
    const one = { report, request: { scope: 'finding' as const, findingId: 'f2' }, requestedBy: 'ana', installationId: 42 };
    const [a, b] = await Promise.all([fixes.create(one, enqueue), fixes.create(one, enqueue)]);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(a.fix?.id).toBe(b.fix?.id);
    expect(a.fix).toMatchObject({ reportId: report.id, scope: 'finding', findingIds: ['f2'], status: 'queued', language: 'es' });

    // "Fix all" leaves out the finding being fixed.
    const all = await fixes.create({ ...one, request: { scope: 'all' } }, enqueue);
    expect(all.fix?.findingIds).toEqual(['f1', 'f3']);
    expect((await fixes.create({ ...one, request: { scope: 'all' } }, enqueue)).fix).toBeNull();

    // A fix that opened a pull request covers what it fixed; what it could not fix can be asked again.
    const first = a.fix!;
    expect(await fixes.save({ ...first, status: 'running', requestedBy: 'mallory', findingIds: ['f1'] })).toBe('saved');
    expect(await fixes.save({ ...first, owner: 'Evil' })).toBe('mismatch');
    const pull = { number: 9, url: 'https://github.com/Acme/x/pull/9', branch: 'lyzard/fix-1' };
    expect(await fixes.save({ ...first, status: 'done', pull, outcomes: [{ findingId: 'f2', status: 'fixed', note: 'ok' }] })).toBe('saved');
    expect(await fixes.save({ ...first, status: 'failed' })).toBe('finished');
    const stored = (await fixes.get(first.id))!.fix;
    expect(stored).toMatchObject({ requestedBy: 'ana', findingIds: ['f2'], status: 'done', pull });
    expect((await fixes.list(report.id)).map((fix) => fix.id)).toEqual([all.fix!.id, first.id]);

    const later = await fixes.save({ ...all.fix!, status: 'done', pull: null, outcomes: [{ findingId: 'f1', status: 'human', note: 'policy' }, { findingId: 'f3', status: 'failed', note: 'x' }] });
    expect(later).toBe('saved');
    expect((await fixes.create({ ...one, request: { scope: 'all' } }, enqueue)).fix?.findingIds).toEqual(['f1', 'f3']);
  });

  it('starts a fix from a pick on the newest outcome, and keeps the choice it was made from', async () => {
    const fixes = new FixesStore(db.pool);
    const report = await finishedReport();
    const one = (pick?: { option: number; fromFix: string } | { apply: true; fromFix: string }) => ({ report, request: { scope: 'finding' as const, findingId: 'f1', ...(pick ? { pick } : {}) }, requestedBy: 'ana', installationId: 42 });
    const first = (await fixes.create(one(), async () => undefined)).fix!;
    const options = [{ title: 'Pin by digest', detail: 'Exact.' }];
    const change = { diff: '--- a/Dockerfile\n+++ b/Dockerfile\n', edits: [{ path: 'Dockerfile', find: 'FROM node:22', replace: 'FROM node:22@sha256:abc' }] };
    expect(await fixes.save({ ...first, status: 'done', outcomes: [{ findingId: 'f1', status: 'human', note: 'n', options, change }] })).toBe('saved');

    expect(await fixes.create(one({ option: 2, fromFix: first.id }), async () => undefined)).toEqual({ fix: null, created: false, unavailable: true });
    const picked = (await fixes.create(one({ option: 1, fromFix: first.id }), async () => undefined)).fix!;
    expect(picked.choice).toEqual({ kind: 'option', number: 1, title: 'Pin by digest', detail: 'Exact.' });
    // The worker saves the fix back without (or with another) choice: the stored one stays.
    expect(await fixes.save({ ...picked, status: 'running', choice: null })).toBe('saved');
    expect((await fixes.get(picked.id))!.fix.choice).toEqual(picked.choice);
    expect(await fixes.save({ ...picked, status: 'done', outcomes: [{ findingId: 'f1', status: 'failed', note: 'x' }] })).toBe('saved');
    // That newer outcome has no change: the one the page showed is gone.
    expect((await fixes.create(one({ apply: true, fromFix: first.id }), async () => undefined)).fix).toBeNull();
  });

  it('fails a fix whose job dies, so it can be asked for again', async () => {
    const fixes = new FixesStore(db.pool);
    const queue = new QueueService(db.pool);
    const report = await finishedReport();
    const { fix } = await fixes.create({ report, request: { scope: 'finding', findingId: 'f1' }, requestedBy: 'ana', installationId: 42 }, async (fresh, client) => {
      await queue.enqueue({ type: 'repo.fix', serialKey: `fix:${report.id}`, maxAttempts: 1, payload: { fixId: fresh.id, installationId: 42 } }, client);
    });
    // Earlier tests left jobs in the queue: finish them until this fix's job comes up.
    let job = await queue.lease('w1');
    while (job && (job.payload as { fixId?: string }).fixId !== fix!.id) {
      await queue.complete(job.id, job.leaseToken);
      job = await queue.lease('w1');
    }
    expect(job?.type).toBe('repo.fix');
    await queue.fail(job!.id, job!.leaseToken, 'boom', false);
    expect((await fixes.get(fix!.id))!.fix).toMatchObject({ status: 'failed', error: 'The fix could not run. Ask for it again.', progress: null });
  });
});
