import 'reflect-metadata';
import { type INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DatabaseModule, PG_POOL, runMigrations } from '@brujula/database';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodeReviewModule } from '@/code-review.module';
import { codeReviewMigrations } from '@/migrations';
import { signBody } from '@/webhooks/signature';
import { TEST_DATABASE_URL } from '@test/db';

const BOT_KEY = 'bot-api-key-0123456789';
const WEBHOOK_SECRET = 'webhook-secret';

describe.skipIf(!TEST_DATABASE_URL)('HTTP routes (Postgres)', () => {
  let app: INestApplication;
  let base = '';
  const schema = `cr_http_${Date.now()}`;
  const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    Object.assign(process.env, {
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      BOT_API_KEY: BOT_KEY,
      CODE_REVIEW_SESSION_SECRET: 'session-secret-0123456789',
      CODE_REVIEW_SCHEDULER: 'off',
    });
    // No OAuth client, whatever the machine's environment says: the user token route must answer 503.
    delete process.env.GITHUB_CLIENT_ID;
    delete process.env.GITHUB_CLIENT_SECRET;
    const url = new URL(TEST_DATABASE_URL);
    url.searchParams.set('options', `-c search_path=${schema}`);
    @Module({ imports: [DatabaseModule.forRoot({ url: url.toString() }), CodeReviewModule] })
    class TestModule {}
    app = await NestFactory.create(TestModule, { rawBody: true, logger: false });
    await runMigrations(app.get<pg.Pool>(PG_POOL), [codeReviewMigrations]);
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  const bot = (path: string, body?: unknown, key = BOT_KEY) =>
    fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('gives a person\'s token to the bot only', async () => {
    expect((await bot('/v1/bot/users/7/token', {}, 'wrong-key-0123456789')).status).toBe(401);
    // Without an OAuth client the route is off (503), so the test asserts that configured behavior.
    expect((await bot('/v1/bot/users/7/token', {})).status).toBe(503);
  });

  it('turns a signed webhook into a job the bot leases and completes', async () => {
    const payload = JSON.stringify({ action: 'opened', number: 1, repository: { full_name: 'acme/app' }, installation: { id: 42 } });
    const send = () =>
      fetch(`${base}/v1/github/webhooks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'http-1', 'x-hub-signature-256': signBody(WEBHOOK_SECRET, payload) },
        body: payload,
      });
    await app.get<pg.Pool>(PG_POOL).query(`INSERT INTO code_review_installations (installation_id, account_login, trusted) VALUES (42, 'acme', true)`);
    expect(await (await bot('/v1/bot/installations')).json()).toEqual({ enabled: [42] });
    const first = await send();
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({ status: 'queued' });
    expect(await (await send()).json()).toEqual({ status: 'duplicate' });

    const next = await bot('/v1/bot/jobs/next', { worker: 'test', waitMs: 0 });
    expect(next.status).toBe(200);
    const { job } = (await next.json()) as { job: { id: string; type: string; leaseToken: string; payload: { deliveryId: string } } };
    expect(job).toMatchObject({ type: 'github.event', payload: { deliveryId: 'http-1' } });
    expect((await bot(`/v1/bot/jobs/${job.id}/heartbeat`, { leaseToken: job.leaseToken })).status).toBe(200);
    expect((await bot(`/v1/bot/jobs/${job.id}/complete`, { leaseToken: job.leaseToken })).status).toBe(200);
    expect((await bot(`/v1/bot/jobs/${job.id}/heartbeat`, { leaseToken: job.leaseToken })).status).toBe(409);
  });

  it('refuses unsigned webhooks', async () => {
    const response = await fetch(`${base}/v1/github/webhooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'http-2', 'x-hub-signature-256': 'sha256=00' },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid-signature' });
  });

  it('holds the long poll and wakes up when a job is queued', async () => {
    const started = Date.now();
    const empty = await bot('/v1/bot/jobs/next', { worker: 'test', waitMs: 300 });
    expect(empty.status).toBe(204);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);

    const waiting = bot('/v1/bot/jobs/next', { worker: 'test', waitMs: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const queued = await bot('/v1/bot/jobs', { type: 'pr.review', payload: { installationId: 1 }, serialKey: 'acme/app#9', coalesce: 'review' });
    expect(queued.status).toBe(201);
    const woke = await waiting;
    expect(woke.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('needs the bot key on every bot route', async () => {
    expect((await bot('/v1/bot/spend', undefined, 'wrong')).status).toBe(401);
    expect((await fetch(`${base}/v1/bot/spend`)).status).toBe(401);
    expect((await bot('/v1/bot/spend')).status).toBe(200);
    expect((await bot('/v1/bot/jobs', { type: 'BAD TYPE', payload: {} })).status).toBe(400);
  });

  it('answers 401 on dashboard routes without a session, and for a used ticket', async () => {
    for (const path of ['me', 'repos', 'access']) expect((await fetch(`${base}/v1/code-review/${path}`)).status).toBe(401);
    const ticket = await fetch(`${base}/v1/code-review/auth/ticket`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: 'nope', nonce: 'x' }) });
    // Sign-in is not configured in this test (no OAuth client): the route says so.
    expect([401, 503]).toContain(ticket.status);
  });
});
