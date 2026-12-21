import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AccessGuard, AdminGuard } from '@/access/access.guard';
import { AccessStore } from '@/access/access.store';
import { AccessController } from '@/api/access.controller';
import { codeReviewMigrations } from '@/migrations';
import { QueueService } from '@/queue/queue.service';
import type { WebUser } from '@/types';
import { DeliveriesStore } from '@/webhooks/deliveries.store';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';
import { errorOf, fakeRequest, httpContext, testConfig } from '@test/helpers';

const person = (id: number, login: string): WebUser => ({ id, login, name: null, avatarUrl: `https://avatars.example/${id}` });
const as = (user: WebUser) => fakeRequest({}, { codeReview: { sessionId: 's', user, githubToken: 't' } });
const BOSS = person(1, 'boss');
const ANA = person(7, 'ana');

describe.skipIf(!TEST_DATABASE_URL)('waitlist (Postgres)', () => {
  let db: TestDatabase;
  let queue: QueueService;
  let access: AccessStore;
  let deliveries: DeliveriesStore;
  let controller: AccessController;
  let next = 0;

  beforeAll(async () => {
    db = await testDatabase();
    queue = new QueueService(db.pool);
    access = new AccessStore(db.pool, testConfig({ adminIds: [BOSS.id] }));
    deliveries = new DeliveriesStore(db.pool, queue, access);
    controller = new AccessController(access, queue);
  });
  afterAll(async () => db?.close());
  beforeEach(async () => {
    await db.pool.query('TRUNCATE code_review_access, code_review_installations, code_review_deliveries, code_review_jobs, code_review_sessions CASCADE');
  });

  const deliver = async (event: string, payload: Record<string, unknown>) =>
    (await deliveries.receive({ id: `d-${(next += 1)}`, event, payload })).status;
  const account = (id: number, login: string, type = 'User') => ({ id, login, type, avatar_url: '' });
  const install = (installation: number, owner: ReturnType<typeof account>, sender: ReturnType<typeof account>, action = 'created') =>
    deliver('installation', { action, installation: { id: installation, account: owner }, sender });
  const pull = (installation: number, owner: ReturnType<typeof account>, sender = account(99, 'someone')) =>
    deliver('pull_request', { action: 'opened', installation: { id: installation }, repository: { full_name: `${owner.login}/app`, owner }, sender });

  it('keeps a new person waiting until an admin approves them, and stops at once when blocked', async () => {
    await access.register(ANA);
    const guard = new AccessGuard(access);
    expect((await controller.me(as(ANA))).access).toEqual({ status: 'pending', admin: false, pending: 0 });
    expect((await controller.me(as(BOSS))).access).toEqual({ status: 'approved', admin: true, pending: 1 });
    expect(await errorOf(() => guard.canActivate(httpContext(as(ANA))))).toEqual({ status: 403, code: 'not-approved' });

    await controller.decide(as(BOSS), '7', { status: 'approved' });
    expect(await guard.canActivate(httpContext(as(ANA)))).toBe(true);
    // Signing in again refreshes the profile and keeps the decision.
    await access.register({ ...ANA, login: 'ana-renamed' });
    expect(await access.people()).toMatchObject([{ user: { id: 7, login: 'ana-renamed' }, status: 'approved', decidedBy: 'boss' }]);

    await controller.decide(as(BOSS), '7', { status: 'blocked' });
    expect(await errorOf(() => guard.canActivate(httpContext(as(ANA))))).toEqual({ status: 403, code: 'not-approved' });
  });

  it('lets only admins decide, on people who exist', async () => {
    const guard = new AdminGuard(access);
    expect(await errorOf(() => guard.canActivate(httpContext(as(ANA))))).toEqual({ status: 403, code: 'forbidden' });
    expect(guard.canActivate(httpContext(as(BOSS)))).toBe(true);
    expect(await errorOf(() => controller.decide(as(BOSS), '404', { status: 'approved' }))).toEqual({ status: 404, code: 'not-found' });
    expect(await errorOf(() => controller.decide(as(BOSS), 'x', { status: 'approved' }))).toEqual({ status: 404, code: 'not-found' });
    expect(await errorOf(() => controller.decide(as(BOSS), '1', { status: 'blocked' }))).toEqual({ status: 409, code: 'is-admin' });
    expect(await errorOf(() => controller.decide(as(BOSS), '7', { status: 'pending' }))).toEqual({ status: 400, code: 'invalid-request' });
  });

  it('queues nothing for the installation of someone who is not approved', async () => {
    const ana = account(ANA.id, ANA.login);
    const org = account(500, 'acme', 'Organization');
    expect(await install(10, ana, ana)).toBe('not-approved');
    expect(await install(11, org, ana)).toBe('not-approved');
    expect(await pull(10, ana)).toBe('not-approved');
    expect((await db.pool.query('SELECT 1 FROM code_review_jobs')).rowCount).toBe(0);
    // Installing is enough to be on the waitlist; opening a pull request there is not.
    expect(await access.people()).toMatchObject([{ user: { login: 'ana' }, status: 'pending', installations: ['acme', 'ana'] }]);

    await controller.decide(as(BOSS), '7', { status: 'approved' });
    expect((await queue.lease('w'))?.type).toBe('sweep.labels');
    expect(await access.enabledInstallations()).toEqual([10, 11]);
    expect(await pull(10, ana)).toBe('queued');
    expect(await pull(11, org)).toBe('queued');

    await controller.decide(as(BOSS), '7', { status: 'blocked' });
    expect(await pull(11, org)).toBe('not-approved');
  });

  it('does not enable an account because an approved person is active in it', async () => {
    await access.register(ANA);
    await controller.decide(as(BOSS), '7', { status: 'approved' });
    const stranger = account(8, 'stranger');
    expect(await pull(20, stranger, account(ANA.id, ANA.login))).toBe('not-approved');
    expect(await install(20, stranger, stranger)).toBe('not-approved');
    expect(await deliver('pull_request', { action: 'opened', repository: { full_name: 'x/y' } })).toBe('not-approved');
  });

  it("works for an admin's installation, and forgets it once uninstalled", async () => {
    const org = account(500, 'acme', 'Organization');
    const boss = account(BOSS.id, BOSS.login);
    expect(await install(30, org, boss)).toBe('queued');
    expect(await install(30, org, boss, 'deleted')).toBe('ignored');
    expect(await access.enabledInstallations()).toEqual([]);
  });

  it('keeps the team and its installations working when the waitlist arrives', async () => {
    const old = account(500, 'acme', 'Organization');
    await db.pool.query(`INSERT INTO code_review_sessions (id, user_id, login, user_json, github_token_enc, expires_at)
      VALUES ('s1', 7, 'ana', '{"name":"Ana","avatarUrl":"a"}', 'x', now()), ('s2', 7, 'ana', '{"name":"Ana","avatarUrl":"a"}', 'x', now())`);
    await db.pool.query(`INSERT INTO code_review_deliveries (delivery_id, event, installation_id, repository)
      VALUES ('o1', 'push', 40, 'acme/app'), ('o2', 'installation', 40, NULL), ('o3', 'push', NULL, 'x/y')`);
    await db.pool.query('DROP TABLE code_review_access, code_review_installations');
    await db.pool.query(codeReviewMigrations.migrations.find((migration) => migration.name === '0004_access')!.sql);
    expect(await access.status(7)).toBe('approved');
    expect(await access.enabledInstallations()).toEqual([40]);
    expect(await pull(40, old)).toBe('queued');
  });
});
