import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AccessService } from '@/access/access.service';
import { AccessStore } from '@/access/access.store';
import { deriveSessionKeys, hashToken } from '@/auth/crypto';
import { SessionsStore } from '@/auth/sessions.store';
import { codeReviewMigrations } from '@/migrations';
import { QueueService } from '@/queue/queue.service';
import type { WebUser } from '@/types';
import { DeliveriesStore } from '@/webhooks/deliveries.store';
import { testApi, type TestApi } from '@test/app';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';
import { testConfig } from '@test/helpers';

const user = (id: number, login: string): WebUser => ({ id, login, name: null, avatarUrl: `https://avatars.example/${id}` });
const BOSS = user(1, 'boss');
const ANA = user(7, 'ana');
const TABLES = 'code_review_access, code_review_access_wallets, code_review_installations, code_review_deliveries, code_review_jobs, code_review_sessions';

describe.skipIf(!TEST_DATABASE_URL)('people (Postgres)', () => {
  let db: TestDatabase;
  let api: TestApi;
  let access: AccessStore;
  let deliveries: DeliveriesStore;
  const tokens: Record<string, string> = {};
  let next = 0;

  beforeAll(async () => {
    db = await testDatabase();
  });
  afterAll(async () => db?.close());
  beforeEach(async () => {
    await db.pool.query(`TRUNCATE ${TABLES} CASCADE`);
    api = await testApi({ pool: db.pool, github: { repositories: async () => [] }, config: { adminIds: [BOSS.id], appSlug: 'lyzard' } });
    access = api.app.get(AccessStore);
    deliveries = api.app.get(DeliveriesStore);
    for (const one of [BOSS, ANA]) tokens[one.login] = await signIn(one);
  });
  afterEach(() => api.close());

  async function signIn(one: WebUser): Promise<string> {
    const sessions = api.app.get(SessionsStore);
    const ticket = await sessions.create(one, 'ghu_x', 600, deriveSessionKeys(testConfig().sessionSecret!), hashToken('nonce'));
    const session = await sessions.redeem(ticket, 'nonce');
    if (session.status !== 'redeemed') throw new Error(session.status);
    return session.token;
  }
  const as = (login: string) => ({ token: tokens[login] });
  const decide = (id: number | string, status: string, login = 'boss') => api.call(`PATCH /api/v2/people/${id}`, { ...as(login), body: { status } });
  const repositoriesOfAna = async () => (await api.call('GET /api/v2/repositories', as('ana'))).code;

  const deliver = async (event: string, payload: Record<string, unknown>) =>
    (await deliveries.receive({ id: `d-${(next += 1)}`, event, payload })).status;
  const account = (id: number, login: string, type = 'User') => ({ id, login, type, avatar_url: '' });
  const install = (installation: number, owner: ReturnType<typeof account>, sender: ReturnType<typeof account>, action = 'created') =>
    deliver('installation', { action, installation: { id: installation, account: owner }, sender });
  const pull = (installation: number, owner: ReturnType<typeof account>, sender = account(99, 'someone')) =>
    deliver('pull_request', { action: 'opened', installation: { id: installation }, repository: { full_name: `${owner.login}/app`, owner }, sender });

  it('keeps a new person waiting until they are approved, and stops them at once when blocked', async () => {
    await access.register(ANA);
    expect((await api.call('GET /api/v2/people/me', as('ana'))).data).toEqual({ user: ANA, access: { status: 'pending', admin: false, pending: 0 } });
    expect((await api.call('GET /api/v2/people/me', as('boss'))).data).toEqual({ user: BOSS, access: { status: 'approved', admin: true, pending: 1 } });
    expect(await repositoriesOfAna()).toBe('person_not_approved');

    expect(await decide(7, 'approved')).toMatchObject({ status: 200, message: 'Decision saved', data: { status: 'approved', decidedBy: 'boss' } });
    expect(await repositoriesOfAna()).toBe('ok');
    // Signing in again refreshes the profile and keeps the decision.
    await access.register({ ...ANA, login: 'ana-renamed' });
    expect((await api.call('GET /api/v2/people', as('boss'))).data).toMatchObject({
      total: 1,
      items: [{ user: { id: 7, login: 'ana-renamed' }, status: 'approved', decidedBy: 'boss' }],
    });

    await decide(7, 'blocked');
    expect(await repositoriesOfAna()).toBe('person_blocked');
  });

  it('lists by state, a page at a time, and shows one person', async () => {
    for (let id = 10; id < 15; id += 1) await access.register(user(id, `user-${id}`));
    await decide(12, 'approved');
    const pending = await api.call<{ items: { user: WebUser }[]; total: number }>('GET /api/v2/people?status=pending&limit=3', as('boss'));
    expect(pending.data).toMatchObject({ total: 4, limit: 3, offset: 0 });
    expect(pending.data.items).toHaveLength(3);
    const last = await api.call('GET /api/v2/people?status=pending&limit=3&offset=3', as('boss'));
    expect(last.data).toMatchObject({ total: 4, items: [{}] });
    expect((await api.call('GET /api/v2/people/12', as('boss'))).data).toMatchObject({ user: { login: 'user-12' }, status: 'approved' });
    expect(await api.call('GET /api/v2/people/404', as('boss'))).toMatchObject({ status: 404, code: 'not_found' });
  });

  it('lets only administrators decide, about people who exist', async () => {
    await access.register(ANA);
    expect(await decide(7, 'approved', 'ana')).toMatchObject({ status: 403, code: 'admin_required' });
    expect(await api.call('GET /api/v2/people', as('ana'))).toMatchObject({ status: 403, code: 'admin_required' });
    expect(await api.call('GET /api/v2/people')).toMatchObject({ status: 401, code: 'github_session_required' });
    expect(await decide(404, 'approved')).toMatchObject({ status: 404, code: 'not_found' });
    expect(await decide('x', 'approved')).toMatchObject({ status: 400, data: { errors: [{ field: 'id' }] } });
    expect(await decide(1, 'blocked')).toMatchObject({ status: 409, code: 'person_is_admin' });
    expect(await decide(7, 'pending')).toMatchObject({ status: 400, data: { errors: [{ field: 'status' }] } });
    expect(await api.call('DELETE /api/v2/people/7', as('boss'))).toMatchObject({ status: 405, code: 'action_unavailable' });
  });

  it('queues nothing for the installation of someone who is not approved', async () => {
    const ana = account(ANA.id, ANA.login);
    const org = account(500, 'acme', 'Organization');
    expect(await install(10, ana, ana)).toBe('not-approved');
    expect(await install(11, org, ana)).toBe('not-approved');
    expect(await pull(10, ana)).toBe('not-approved');
    expect((await db.pool.query('SELECT 1 FROM code_review_jobs')).rowCount).toBe(0);
    // Installing is enough to be on the waitlist; opening a pull request there is not.
    expect((await api.call('GET /api/v2/people', as('boss'))).data).toMatchObject({
      total: 1,
      items: [{ user: { login: 'ana' }, status: 'pending', installations: ['acme', 'ana'] }],
    });

    await decide(7, 'approved');
    expect((await api.app.get(QueueService).lease('w'))?.type).toBe('sweep.labels');
    expect(await access.enabledInstallations()).toEqual([10, 11]);
    expect(await pull(10, ana)).toBe('queued');
    expect(await pull(11, org)).toBe('queued');

    await decide(7, 'blocked');
    expect(await pull(11, org)).toBe('not-approved');
  });

  it('does not enable an account because an approved person is active in it', async () => {
    await access.register(ANA);
    await decide(7, 'approved');
    const stranger = account(8, 'stranger');
    expect(await pull(20, stranger, account(ANA.id, ANA.login))).toBe('not-approved');
    expect(await install(20, stranger, stranger)).toBe('not-approved');
    expect(await deliver('pull_request', { action: 'opened', repository: { full_name: 'x/y' } })).toBe('not-approved');
  });

  it('knows the person behind a session and behind a linked wallet', async () => {
    const service = api.app.get(AccessService);
    await access.register(ANA);
    expect(await service.person(tokens.ana)).toMatchObject({ user: { id: 7 }, status: 'pending' });
    expect(await service.person('forged')).toBeNull();
    expect(await service.person(undefined)).toBeNull();

    expect(await service.walletApproved('GANA')).toBe(false);
    await service.linkWallet(ANA.id, 'GANA');
    expect(await service.walletApproved('GANA')).toBe(false);
    await decide(7, 'approved');
    expect(await service.walletApproved('GANA')).toBe(true);
    expect(await service.walletApproved('GOTHER')).toBe(false);
    await decide(7, 'blocked');
    expect(await service.walletApproved('GANA')).toBe(false);
    await service.linkWallet(BOSS.id, 'GANA');
    expect(await service.walletApproved('GANA')).toBe(true);
  });

  it("works for an administrator's installation, and forgets it once uninstalled", async () => {
    const org = account(500, 'acme', 'Organization');
    const boss = account(BOSS.id, BOSS.login);
    expect(await install(30, org, boss)).toBe('queued');
    expect(await install(30, org, boss, 'deleted')).toBe('ignored');
    expect(await access.enabledInstallations()).toEqual([]);
  });

  it('puts everyone who had signed in on the waitlist, and keeps the installations it already worked for', async () => {
    const old = account(500, 'acme', 'Organization');
    await db.pool.query('TRUNCATE code_review_sessions CASCADE');
    await db.pool.query(`INSERT INTO code_review_sessions (id, user_id, login, user_json, github_token_enc, expires_at)
      VALUES ('s1', 7, 'ana', '{"name":"Ana","avatarUrl":"a"}', 'x', now()), ('s2', 7, 'ana', '{"name":"Ana","avatarUrl":"a"}', 'x', now())`);
    await db.pool.query(`INSERT INTO code_review_deliveries (delivery_id, event, installation_id, repository)
      VALUES ('o1', 'push', 40, 'acme/app'), ('o2', 'installation', 40, NULL), ('o3', 'push', NULL, 'x/y')`);
    await db.pool.query('DROP TABLE code_review_access, code_review_access_wallets, code_review_installations');
    await db.pool.query(codeReviewMigrations.migrations.find((migration) => migration.name === '0004_access')!.sql);
    expect(await access.people({ limit: 10, offset: 0 })).toMatchObject({ total: 1, items: [{ user: { id: 7, name: 'Ana' }, status: 'pending' }] });
    expect(await access.enabledInstallations()).toEqual([40]);
    expect(await pull(40, old)).toBe('queued');
  });
});
