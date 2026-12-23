import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deriveSessionKeys, hashToken, randomToken } from '@/auth/crypto';
import { GrantsStore } from '@/auth/grants.store';
import { type RedeemOutcome, SessionsStore } from '@/auth/sessions.store';
import { StateStore } from '@/bot/state.store';
import { OAuthError, type TokenGrant, type WebGitHub } from '@/github/web-github';
import { QueueService } from '@/queue/queue.service';
import { FixesStore } from '@/reports/fixes.store';
import { ReportsStore } from '@/reports/reports.store';
import type { ProjectReport, PullStatus, ReportFix } from '@/types';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';

const user = { id: 7, login: 'ana', name: 'Ana', avatarUrl: 'https://avatars.githubusercontent.com/u/7' };
const keys = deriveSessionKeys('session-secret-0123456789');

describe.skipIf(!TEST_DATABASE_URL)('stores (Postgres)', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await testDatabase();
  });
  afterAll(async () => db?.close());

  describe('grants', () => {
    const refreshed: string[] = [];
    let answer: () => TokenGrant;
    const github = { refresh: async (token: string) => (refreshed.push(token), answer()) } as unknown as WebGitHub;

    it('keeps one encrypted grant per person and renews it once when it is about to expire', async () => {
      const grants = new GrantsStore(db.pool);
      expect(await grants.token(user.id, github, keys)).toBeNull();
      await grants.save(user, { token: 'ghu_1', expiresIn: 28_800, refreshToken: 'ghr_1', refreshExpiresIn: 1000 }, keys);
      expect(await grants.token(user.id, github, keys)).toEqual({ token: 'ghu_1', login: 'ana' });
      expect(refreshed).toEqual([]);

      await grants.save(user, { token: 'ghu_2', expiresIn: 60, refreshToken: 'ghr_2', refreshExpiresIn: 1000 }, keys);
      answer = () => ({ token: 'ghu_3', expiresIn: 28_800, refreshToken: 'ghr_3', refreshExpiresIn: 1000 });
      // Two jobs at once: the refresh token works once.
      const both = await Promise.all([grants.token(user.id, github, keys), grants.token(user.id, github, keys)]);
      expect(both).toEqual([{ token: 'ghu_3', login: 'ana' }, { token: 'ghu_3', login: 'ana' }]);
      expect(refreshed).toEqual(['ghr_2']);
      const { rows } = await db.pool.query<Record<string, unknown>>('SELECT * FROM code_review_grants');
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toMatch(/gh[ur]_/);
    });

    it('survives an outage, and forgets a grant GitHub refuses or a blocked person\'s', async () => {
      const grants = new GrantsStore(db.pool);
      const other = { ...user, id: 8, login: 'beto' };
      const save = () => grants.save(other, { token: 'ghu_1', expiresIn: 60, refreshToken: 'ghr_1', refreshExpiresIn: 1000 }, keys);
      await save();
      answer = () => {
        throw new OAuthError('GitHub answered 502');
      };
      await expect(grants.token(other.id, github, keys)).rejects.toThrow('502');
      answer = () => ({ token: 'ghu_4', expiresIn: 28_800 });
      expect(await grants.token(other.id, github, keys)).toMatchObject({ token: 'ghu_4' });

      await db.pool.query(`INSERT INTO code_review_access (user_id, login, status) VALUES (8, 'beto', 'blocked')`);
      expect(await grants.token(other.id, github, keys)).toBeNull();
      await db.pool.query('DELETE FROM code_review_access WHERE user_id = 8');

      await save();
      answer = () => {
        throw new OAuthError('bad_refresh_token', true);
      };
      expect(await grants.token(other.id, github, keys)).toBeNull();
      expect((await db.pool.query('SELECT 1 FROM code_review_grants WHERE user_id = 8')).rows).toHaveLength(0);
    });
  });

  describe('sessions', () => {
    const nonce = randomToken(32);
    const redeemed = (outcome: RedeemOutcome) => {
      if (outcome.status !== 'redeemed') throw new Error(`expected a redeemed ticket, got ${outcome.status}`);
      return outcome;
    };

    it('trades a ticket once for a token stored only as a hash', async () => {
      const sessions = new SessionsStore(db.pool);
      const ticket = await sessions.create(user, 'ghu_secret_token', 3600, keys, hashToken(nonce));
      const first = redeemed(await sessions.redeem(ticket, nonce));
      expect(first.user).toEqual(user);
      expect(await sessions.redeem(ticket, nonce)).toEqual({ status: 'unknown' });
      const row = (await db.pool.query<{ token_hash: string; github_token_enc: string }>('SELECT token_hash, github_token_enc FROM code_review_sessions')).rows[0]!;
      expect(row.token_hash).not.toBe(first.token);
      expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.github_token_enc).not.toContain('ghu_secret_token');
      const ticketRow = (await db.pool.query<{ ticket_hash: string; nonce_hash: string }>('SELECT ticket_hash, nonce_hash FROM code_review_tickets')).rows[0]!;
      expect(ticketRow.ticket_hash).not.toBe(ticket);
      expect(ticketRow.nonce_hash).toBe(hashToken(nonce));

      const session = await sessions.authenticate(first.token, keys);
      expect(session).toMatchObject({ user, githubToken: 'ghu_secret_token' });
      expect(await sessions.authenticate('wrong', keys)).toBeNull();
      expect(await sessions.authenticate(first.token, deriveSessionKeys('other secret'))).toBeNull();
      await sessions.revoke(session!.sessionId);
      expect(await sessions.authenticate(first.token, keys)).toBeNull();
    });

    it('only redeems a ticket in the browser that started sign-in', async () => {
      const sessions = new SessionsStore(db.pool);
      // The attacker starts sign-in with their own account and sends the victim the ticket.
      const ticket = await sessions.create({ ...user, login: 'mallory' }, 'ghu_attacker', 3600, keys, hashToken(nonce));
      expect(await sessions.redeem(ticket, randomToken(32))).toEqual({ status: 'wrong-nonce' });
      // Used up: not even the right nonce brings it back, and its session is revoked.
      expect(await sessions.redeem(ticket, nonce)).toEqual({ status: 'unknown' });
      const revoked = await db.pool.query<{ revoked_at: Date | null; token_hash: string | null }>(
        `SELECT revoked_at, token_hash FROM code_review_sessions WHERE login = 'mallory'`,
      );
      expect(revoked.rows[0]?.revoked_at).not.toBeNull();
      expect(revoked.rows[0]?.token_hash).toBeNull();
    });

    it('refuses an expired ticket and an expired session', async () => {
      const sessions = new SessionsStore(db.pool);
      const ticket = await sessions.create(user, 'ghu_a', 3600, keys, hashToken(nonce));
      await db.pool.query(`UPDATE code_review_tickets SET expires_at = now() - interval '1 second'`);
      expect(await sessions.redeem(ticket, nonce)).toEqual({ status: 'unknown' });
      const second = await sessions.create(user, 'ghu_b', 3600, keys, hashToken(nonce));
      const live = redeemed(await sessions.redeem(second, nonce));
      await db.pool.query(`UPDATE code_review_sessions SET expires_at = now() - interval '1 second'`);
      expect(await sessions.authenticate(live.token, keys)).toBeNull();
    });

    it('redeems a ticket once even when the dashboard races itself', async () => {
      const sessions = new SessionsStore(db.pool);
      const ticket = await sessions.create(user, 'ghu_c', 3600, keys, hashToken(nonce));
      const results = await Promise.all([sessions.redeem(ticket, nonce), sessions.redeem(ticket, nonce), sessions.redeem(ticket, nonce)]);
      expect(results.filter((result) => result.status === 'redeemed')).toHaveLength(1);
    });
  });

  describe('state', () => {
    it('saves routing memory with optimistic revisions', async () => {
      const state = new StateStore(db.pool);
      expect(await state.getRouting('acme/app|review')).toEqual({ stats: null, revision: 0 });
      expect(await state.putRouting('acme/app|review', { history: {} }, 0)).toBe(true);
      expect(await state.putRouting('acme/app|review', { history: { x: 1 } }, 0)).toBe(false);
      expect(await state.putRouting('acme/app|review', { history: { x: 2 } }, 1)).toBe(true);
      expect(await state.getRouting('acme/app|review')).toEqual({ stats: { history: { x: 2 } }, revision: 2 });
    });

    it('adds spend atomically', async () => {
      const state = new StateStore(db.pool);
      await Promise.all(Array.from({ length: 10 }, () => state.addSpend(0.25)));
      const today = await state.spendToday();
      expect(today.spentUsd).toBeCloseTo(2.5);
      expect(today.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('lets one claimer win a throttle per interval', async () => {
      const state = new StateStore(db.pool);
      const claims = await Promise.all([state.claimThrottle('branch-sweep:acme/app', 60_000), state.claimThrottle('branch-sweep:acme/app', 60_000)]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      await state.releaseThrottle('branch-sweep:acme/app');
      expect(await state.claimThrottle('branch-sweep:acme/app', 60_000)).toBe(true);
    });

    it('keeps the latest status per pull request', async () => {
      const state = new StateStore(db.pool);
      const status = { owner: 'Acme', repo: 'App', number: 3, openFindings: { critical: 0, major: 1, minor: 0, nit: 0 }, updatedAt: 'x' } as PullStatus;
      await state.putPullStatus(status);
      await state.putPullStatus({ ...status, updatedAt: 'y' });
      const map = await state.pullStatuses('acme', 'app', [3, 4]);
      expect(map.get(3)?.updatedAt).toBe('y');
      expect(map.has(4)).toBe(false);
    });

    it('remembers the slug the workers report', async () => {
      const state = new StateStore(db.pool);
      await state.workerHeartbeat({ worker: 'host-1', appSlug: 'lyzard-dev', model: 'm', ledger: 'testnet', concurrency: 2, running: 0, startedAt: 'x', version: '0.1.0' });
      expect(await state.latestAppSlug()).toBe('lyzard-dev');
      expect((await state.workers())[0]?.worker).toBe('host-1');
    });
  });

  describe('reports', () => {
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

  describe('report fixes', () => {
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
});
