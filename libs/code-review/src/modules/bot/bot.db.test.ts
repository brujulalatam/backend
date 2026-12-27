import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LeasedJob } from '@/queue/queue.service';
import { ReportsStore } from '@/reports/reports.store';
import { FixesStore } from '@/reports/fixes.store';
import { signBody } from '@/webhooks/signature';
import { testApi, type TestApi } from '@test/app';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';
import { BOT_KEY, WEBHOOK_SECRET } from '@test/helpers';
import { projectReport, pullStatus } from '@test/repositories';

describe.skipIf(!TEST_DATABASE_URL)('the API of the bot (Postgres)', () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeAll(async () => {
    db = await testDatabase();
    api = await testApi({ pool: db.pool, github: null });
  });
  afterAll(async () => {
    await api?.close();
    await db?.close();
  });

  const bot = <T = Record<string, unknown>>(what: string, body?: unknown, token = BOT_KEY) => api.call<T>(what.replace(' ', ' /api/v2/bot'), { token, body });
  const lease = async (waitMs = 0) => (await bot<{ job: LeasedJob | null }>('POST /jobs/leases', { worker: 'test', waitMs })).data.job;

  it('needs its key in every call', async () => {
    expect(await bot('GET /spend', undefined, 'wrong')).toMatchObject({ status: 401, code: 'bot_key_invalid' });
    expect(await api.call('GET /api/v2/bot/spend')).toMatchObject({ status: 401, code: 'bot_key_invalid' });
    expect(await api.call('GET /api/v2/bot/spend', { headers: { authorization: `Basic ${BOT_KEY}` } })).toMatchObject({ status: 401 });
    expect((await bot('GET /spend')).status).toBe(200);
  });

  it('turns a signed delivery into a job that a worker takes and finishes', async () => {
    const body = JSON.stringify({ action: 'opened', number: 1, repository: { full_name: 'acme/app' }, installation: { id: 42 } });
    const headers = { 'x-github-event': 'pull_request', 'x-github-delivery': 'http-1', 'x-hub-signature-256': signBody(WEBHOOK_SECRET, Buffer.from(body)) };
    const send = () => api.call('POST /v1/github/webhooks', { body, headers });
    await db.pool.query(`INSERT INTO code_review_installations (installation_id, account_login, trusted) VALUES (42, 'acme', true)`);
    expect((await bot('GET /installations')).data).toEqual({ enabled: [42] });
    expect(await send()).toMatchObject({ status: 202, data: { status: 'queued' } });
    expect((await send()).data).toEqual({ status: 'duplicate' });

    const job = (await lease())!;
    expect(job).toMatchObject({ type: 'github.event', payload: { deliveryId: 'http-1' } });
    const held = { leaseToken: job.leaseToken };
    expect((await bot(`POST /jobs/${job.id}/heartbeats`, held)).data).toMatchObject({ leaseExpiresAt: expect.any(String) as string });
    expect((await bot(`POST /jobs/${job.id}/completion`, held)).data).toEqual({ status: 'done' });
    expect(await bot(`POST /jobs/${job.id}/heartbeats`, held)).toMatchObject({ status: 409, code: 'lease_lost' });
  });

  it('waits for a job, and wakes up when one is queued', async () => {
    const started = Date.now();
    expect(await lease(300)).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);

    const waiting = lease(10_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const queued = await bot('POST /jobs', { type: 'pr.review', payload: { installationId: 1 }, serialKey: 'acme/app#9', coalesce: 'review' });
    expect(queued).toMatchObject({ status: 201, data: { coalesced: false, duplicate: false } });
    const job = (await waiting)!;
    expect(job.type).toBe('pr.review');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((await bot(`POST /jobs/${job.id}/failure`, { leaseToken: job.leaseToken, error: 'boom', retry: false })).data).toEqual({ status: 'dead', runAfter: null });
    expect(await bot('POST /jobs', { type: 'BAD TYPE', payload: {} })).toMatchObject({ status: 400, data: { errors: [{ field: 'type' }] } });
  });

  it('gives back the job of a worker that hung up while it waited', async () => {
    const gone = new AbortController();
    const address = await api.app.getUrl();
    const waiting = fetch(`${address}/api/v2/bot/jobs/leases`, {
      method: 'POST',
      signal: gone.signal,
      headers: { authorization: `Bearer ${BOT_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ worker: 'gone', waitMs: 10_000 }),
    }).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 100));
    gone.abort();
    await waiting;
    await bot('POST /jobs', { type: 'pr.review', payload: {} });
    const job = await lease(2_000);
    expect(job).toMatchObject({ type: 'pr.review', attempts: 1 });
    await bot(`POST /jobs/${job!.id}/completion`, { leaseToken: job!.leaseToken });
  });

  it('reads and saves a report and its fixes, and never changes a finished one', async () => {
    const input = { owner: 'Acme', repo: 'App', branch: 'main', requestedBy: 'ana', language: 'es' as const, installationId: 42 };
    const { report } = await api.app.get(ReportsStore).createUnlessActive(input, async () => undefined);
    const done = { ...projectReport(), id: report.id, extra: 'kept' };
    const save = (body: unknown, id = report.id) => bot(`PUT /reports/${id}`, body);
    expect((await bot(`GET /reports/${report.id}`)).data).toMatchObject({ id: report.id, status: 'queued' });
    expect(await save({ report: { ...done, id: '20261221000000000-ffffff' } })).toMatchObject({ status: 400, code: 'id_mismatch' });
    expect(await save({ report: { ...done, owner: 'Evil' } })).toMatchObject({ status: 409, code: 'repository_mismatch' });
    expect(await save({ report: done, ledgerKey: 'zz' })).toMatchObject({ status: 400, data: { errors: [{ field: 'ledgerKey' }] } });
    expect((await save({ report: done, ledgerKey: 'ab'.repeat(32) })).data).toEqual({ status: 'saved' });
    expect(await save({ report: done })).toMatchObject({ status: 409, code: 'report_finished' });
    // What it does not know is kept too: the hash on Stellar covers all of it.
    expect((await bot(`GET /reports/${report.id}`)).data).toMatchObject({ status: 'done', extra: 'kept' });
    expect(await bot('GET /reports/20261221000000000-ffffff')).toMatchObject({ status: 404, code: 'report_not_found' });

    const stored = { ...done, requestedBy: 'ana' };
    const { fix } = await api.app.get(FixesStore).create({ report: stored, request: { scope: 'all' }, requestedBy: 'ana', installationId: 42 }, async () => undefined);
    const saveFix = (changes: object) => bot(`PUT /fixes/${fix!.id}`, { fix: { ...fix!, ...changes } });
    expect((await bot(`GET /fixes/${fix!.id}`)).data).toMatchObject({ fix: { id: fix!.id }, report: { id: report.id } });
    expect((await saveFix({ status: 'running' })).data).toEqual({ status: 'saved' });
    expect(await saveFix({ status: 'done', outcomes: [{ findingId: 'f1', status: 'maybe', note: '' }] })).toMatchObject({ status: 400 });
    expect((await saveFix({ status: 'done', outcomes: [{ findingId: 'f1', status: 'fixed', note: 'ok' }] })).status).toBe(200);
    expect(await saveFix({ status: 'done' })).toMatchObject({ status: 409, code: 'fix_finished' });
    expect(await bot('GET /fixes/20261221000000000-ffffff')).toMatchObject({ status: 404, code: 'fix_not_found' });
  });

  it('keeps what the workers share', async () => {
    expect((await bot('GET /routing?scope=acme/app')).data).toEqual({ stats: null, revision: 0 });
    expect((await bot('PUT /routing', { scope: 'acme/app', stats: { reviews: 1 }, revision: 0 })).data).toEqual({ revision: 1 });
    expect(await bot('PUT /routing', { scope: 'acme/app', stats: {}, revision: 0 })).toMatchObject({ status: 409, code: 'revision_mismatch' });

    expect((await bot('POST /spend', { usd: 0.5 })).data).toMatchObject({ spentUsd: 0.5 });
    expect((await bot('GET /spend')).data).toMatchObject({ spentUsd: 0.5 });

    const claim = { key: 'sweep:acme/app', intervalMs: 60_000 };
    expect((await bot('POST /throttles/claims', claim)).data).toEqual({ claimed: true });
    expect((await bot('POST /throttles/claims', claim)).data).toEqual({ claimed: false });
    expect((await bot('POST /throttles/releases', { key: claim.key })).data).toEqual({ released: true });
    expect((await bot('POST /throttles/claims', claim)).data).toEqual({ claimed: true });

    expect((await bot('PUT /pulls/status', pullStatus())).data).toEqual({ status: 'saved' });
    const worker = { worker: 'vps-1', appSlug: 'lyzard', model: 'm', ledger: '', concurrency: 2, running: 0, startedAt: '2026-12-27T00:00:00.000Z', version: '1.0.0' };
    expect((await bot('PUT /workers', worker)).data).toEqual({ seen: true });
    expect((await bot('GET /status')).data).toMatchObject({ workers: [{ worker: 'vps-1' }] });
  });

  it('has no token of a person when GitHub is not set up', async () => {
    expect(await bot('POST /people/7/tokens', {}, 'wrong')).toMatchObject({ status: 401 });
    expect(await bot('POST /people/7/tokens', {})).toMatchObject({ status: 503, code: 'not_configured' });
  });

  it('does not record what the bot asks all the time', () => {
    const operations = new Set(api.recorded.map(({ operation }) => operation));
    expect([...operations].sort()).toEqual([
      'bot.fixes.save',
      'bot.jobs.complete',
      'bot.jobs.create',
      'bot.jobs.fail',
      'bot.reports.save',
      'bot.userToken',
      'webhooks.receive',
    ]);
  });
});
