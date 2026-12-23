import { describe, expect, it } from 'vitest';
import type { AccessStore } from '@/access/access.store';
import { RepositoriesService } from '@/api/repositories.service';
import type { SessionContext, SessionsStore } from '@/auth/sessions.store';
import type { StateStore } from '@/bot/state.store';
import { GitHubStatusError, GitHubWeb, type WebGitHub } from '@/github/web-github';
import type { EnqueueInput, QueueService } from '@/queue/queue.service';
import { type FixesStore, type NewFix, choiceFor } from '@/reports/fixes.store';
import type { ReportsStore } from '@/reports/reports.store';
import type { FixOutcome, ProjectReport, PullStatus, ReportFix, WebPull, WebRepo } from '@/types';
import { errorOf, testConfig } from '@test/helpers';

const repo = (overrides: Partial<WebRepo> = {}): WebRepo => ({
  installationId: 42,
  owner: 'Acme',
  name: 'App',
  private: true,
  archived: false,
  description: null,
  defaultBranch: 'main',
  canWrite: true,
  htmlUrl: 'https://github.com/Acme/App',
  ...overrides,
});

const pull: WebPull = { number: 7, title: 'Fix', author: 'ana', headRef: 'fix', draft: false, updatedAt: '2026-12-17T00:00:00Z', htmlUrl: 'https://github.com/Acme/App/pull/7' };

const finding = (id: string) => ({
  id,
  path: 'src/app.ts',
  startLine: 3,
  endLine: 4,
  severity: 'major' as const,
  category: 'bug',
  title: `Problem ${id}`,
  explanation: 'x',
  recommendation: 'y',
});

const doneReport = (overrides: Partial<ProjectReport> = {}): ProjectReport => ({
  id: '20261221000000000-abcdef',
  owner: 'Acme',
  repo: 'App',
  branch: 'main',
  sha: 'a'.repeat(40),
  requestedBy: 'ana',
  language: 'es',
  status: 'done',
  progress: null,
  createdAt: '2026-12-21T00:00:00Z',
  finishedAt: '2026-12-21T00:10:00Z',
  error: null,
  coverage: null,
  result: { summary: 's', architecture: 'a', strengths: [], risk: 'high', findings: [finding('f1'), finding('f2')], recommendations: [] },
  usage: null,
  anchor: null,
  ...overrides,
});

function setup(repos: WebRepo[], options: { fail?: number; report?: ProjectReport | null; nothingToFix?: boolean; enabled?: number[] } = {}) {
  const session: SessionContext = { sessionId: 's1', user: { id: 1, login: 'ana', name: null, avatarUrl: '' }, githubToken: 'ghu_x' };
  const github: WebGitHub = {
    authorizeUrl: () => '',
    exchangeCode: async () => ({ token: '', expiresIn: null }),
    refresh: async () => ({ token: '', expiresIn: null }),
    user: async () => session.user,
    repositories: async () => {
      if (options.fail) throw new GitHubStatusError(options.fail, '/user/installations');
      return repos;
    },
    branches: async () => ['main', 'develop'],
    pullRequests: async () => [pull],
  };
  const revoked: string[] = [];
  const jobs: EnqueueInput[] = [];
  const status = { number: 7, openFindings: { critical: 0, major: 1, minor: 0, nit: 0 } } as PullStatus;
  const fixRequests: NewFix[] = [];
  const report = options.report === undefined ? doneReport() : options.report;
  const fixes = {
    create: async (input: NewFix, onCreate: (fix: ReportFix, client: unknown) => Promise<void>) => {
      fixRequests.push(input);
      if (options.nothingToFix) return { fix: null, created: false };
      const fix = { id: '20261221000001000-123456', findingIds: input.request.scope === 'finding' ? [input.request.findingId] : ['f1', 'f2'] } as ReportFix;
      await onCreate(fix, {});
      return { fix, created: true };
    },
  } as unknown as FixesStore;
  const service = new RepositoriesService(
    testConfig({ appSlug: null }),
    github,
    { revoke: async (id: string) => void revoked.push(id) } as unknown as SessionsStore,
    {
      list: async () => [],
      createUnlessActive: async () => ({ report: { id: 'r', status: 'queued' }, created: true }),
      getForRepo: async (owner: string, name: string, id: string) =>
        report && owner === 'Acme' && name === 'App' && id === report.id ? { report, ledgerKey: null, installationId: 42 } : null,
    } as unknown as ReportsStore,
    { pullStatuses: async () => new Map([[7, status]]), latestAppSlug: async () => 'lyzard-dev' } as unknown as StateStore,
    { enqueue: async (job: EnqueueInput) => (jobs.push(job), { id: '1', coalesced: false, duplicate: false }), events: { emit: () => true } } as unknown as QueueService,
    fixes,
    { installationEnabled: async (id: number) => (options.enabled ?? [42]).includes(id) } as unknown as AccessStore,
  );
  return { service, session, revoked, jobs, status, fixRequests };
}

describe('repository access', () => {
  it('finds repositories case-insensitively among the user\'s', async () => {
    const { service, session } = setup([repo()]);
    expect((await service.repository(session, 'acme', 'app')).name).toBe('App');
  });

  it('answers 404 for a repository the user cannot see or without Lyzard', async () => {
    const { service, session } = setup([repo()]);
    expect(await errorOf(() => service.repository(session, 'acme', 'other'))).toEqual({ status: 404, code: 'not-found' });
    expect(await errorOf(() => service.view(session, 'evil', 'app'))).toEqual({ status: 404, code: 'not-found' });
  });

  it('needs write access to ask for a review or a project report', async () => {
    const { service, session, jobs } = setup([repo({ canWrite: false })]);
    expect(await errorOf(() => service.requestReview(session, 'Acme', 'App', 7))).toEqual({ status: 403, code: 'no-write' });
    expect(await errorOf(() => service.startProject(session, 'Acme', 'App', 'main', 'en'))).toEqual({ status: 403, code: 'no-write' });
    expect(jobs).toHaveLength(0);
  });

  it('starts nothing where nobody approved installed Lyzard, though the person is', async () => {
    const { service, session, jobs, fixRequests } = setup([repo()], { enabled: [7] });
    const refused = { status: 403, code: 'installation-not-approved' };
    expect(await errorOf(() => service.requestReview(session, 'Acme', 'App', 7))).toEqual(refused);
    expect(await errorOf(() => service.startProject(session, 'Acme', 'App', 'main', 'en'))).toEqual(refused);
    expect(await errorOf(() => service.startFix(session, 'Acme', 'App', '20261221000000000-abcdef', { scope: 'all' }))).toEqual(refused);
    expect(jobs).toHaveLength(0);
    expect(fixRequests).toHaveLength(0);
    // Reading stays open: it costs nothing.
    expect((await service.view(session, 'Acme', 'App')).pulls).toHaveLength(1);
  });

  it('queues the manual review job the bot expects', async () => {
    const { service, session, jobs } = setup([repo()]);
    await service.requestReview(session, 'acme', 'app', 7);
    expect(jobs).toEqual([
      {
        type: 'pr.review-request',
        serialKey: 'acme/app#7',
        coalesce: 'manual-review',
        maxAttempts: 3,
        payload: { installationId: 42, pr: { owner: 'Acme', repo: 'App', number: 7 }, request: { requestedBy: 'ana', source: 'web' } },
      },
    ]);
  });

  describe('report fixes', () => {
    const reportId = '20261221000000000-abcdef';

    it('queues one fix job per request, for a finding or for all of them', async () => {
      const { service, session, jobs, fixRequests } = setup([repo()]);
      await service.startFix(session, 'acme', 'app', reportId, { scope: 'finding', findingId: 'f2' });
      await service.startFix(session, 'acme', 'app', reportId, { scope: 'all' });
      expect(fixRequests.map((request) => request.request)).toEqual([{ scope: 'finding', findingId: 'f2' }, { scope: 'all' }]);
      expect(fixRequests[0]).toMatchObject({ requestedBy: 'ana', installationId: 42 });
      expect(jobs).toEqual([
        { type: 'repo.fix', serialKey: 'fix:acme/app', maxAttempts: 1, payload: { installationId: 42, fixId: '20261221000001000-123456' } },
        { type: 'repo.fix', serialKey: 'fix:acme/app', maxAttempts: 1, payload: { installationId: 42, fixId: '20261221000001000-123456' } },
      ]);
    });

    it('needs write access, a finished report and a finding of that report', async () => {
      expect(await errorOf(() => setup([repo({ canWrite: false })]).service.startFix(setup([]).session, 'Acme', 'App', reportId, { scope: 'all' }))).toEqual({
        status: 403,
        code: 'no-write',
      });
      const { service, session, jobs } = setup([repo()]);
      expect(await errorOf(() => service.startFix(session, 'Acme', 'App', '20261221000000000-ffffff', { scope: 'all' }))).toEqual({ status: 404, code: 'not-found' });
      expect(await errorOf(() => service.startFix(session, 'Acme', 'App', reportId, { scope: 'finding', findingId: 'nope' }))).toEqual({
        status: 404,
        code: 'unknown-finding',
      });
      const running = setup([repo()], { report: doneReport({ status: 'running', result: null }) });
      expect(await errorOf(() => running.service.startFix(running.session, 'Acme', 'App', reportId, { scope: 'all' }))).toEqual({ status: 409, code: 'report-not-done' });
      expect(jobs).toHaveLength(0);
    });

    it('answers 409 when every finding is fixed or being fixed', async () => {
      const { service, session, jobs } = setup([repo()], { nothingToFix: true });
      expect(await errorOf(() => service.startFix(session, 'Acme', 'App', reportId, { scope: 'all' }))).toEqual({ status: 409, code: 'nothing-to-fix' });
      expect(jobs).toHaveLength(0);
    });

    it('passes a pick on to the store, and answers 409 choice-unavailable when it is gone', async () => {
      const { service, session, fixRequests } = setup([repo()]);
      await service.startFix(session, 'Acme', 'App', reportId, { scope: 'finding', findingId: 'f2', pick: { option: 2, fromFix: 'x1' } });
      expect(fixRequests[0]!.request).toEqual({ scope: 'finding', findingId: 'f2', pick: { option: 2, fromFix: 'x1' } });
      const gone = setup([repo()], { nothingToFix: true });
      expect(await errorOf(() => gone.service.startFix(gone.session, 'Acme', 'App', reportId, { scope: 'finding', findingId: 'f2', pick: { apply: true, fromFix: 'x1' } }))).toEqual({
        status: 409,
        code: 'choice-unavailable',
      });
    });
  });

  describe('picks on a finding outcome', () => {
    const outcome = (fields: Partial<FixOutcome>): FixOutcome => ({ findingId: 'f1', status: 'human', note: 'n', ...fields });
    const fix = (id: string, status: ReportFix['status'], outcomes: FixOutcome[]): ReportFix =>
      ({ id, status, findingIds: ['f1'], outcomes, pull: null }) as unknown as ReportFix;
    const options = [
      { title: 'Pin by digest', detail: 'Exact, needs updates by hand.' },
      { title: 'Pin by tag', detail: 'Simple, still mutable.' },
    ];
    const change = { diff: '--- a/Dockerfile\n+++ b/Dockerfile\n@@ -1 +1 @@\n-FROM node:22\n+FROM node:22@sha256:abc\n', edits: [{ path: 'Dockerfile', find: 'FROM node:22', replace: 'FROM node:22@sha256:abc' }] };

    it('copies the option or the change from the newest finished outcome of the finding', () => {
      const fixes = [fix('3', 'running', []), fix('2', 'done', [outcome({ options, change })]), fix('1', 'done', [outcome({ options: [options[1]!] })])];
      expect(choiceFor(fixes, 'f1', { option: 2, fromFix: '2' })).toEqual({ kind: 'option', number: 2, title: 'Pin by tag', detail: 'Simple, still mutable.' });
      expect(choiceFor(fixes, 'f1', { apply: true, fromFix: '2' })).toEqual({ kind: 'apply', fromFix: '2', diff: change.diff, edits: change.edits });
      // The page showed fix 1's outcome, and fix 2 answered the finding since: nothing to act on.
      expect(choiceFor(fixes, 'f1', { option: 1, fromFix: '1' })).toBeNull();
    });

    it('refuses a pick the newest outcome does not offer', () => {
      expect(choiceFor([fix('2', 'done', [outcome({ options })])], 'f1', { option: 3, fromFix: '2' })).toBeNull();
      expect(choiceFor([fix('2', 'done', [outcome({ options })])], 'f1', { apply: true, fromFix: '2' })).toBeNull();
      // A newer outcome replaces the one the page showed: its options are gone.
      expect(choiceFor([fix('2', 'done', [outcome({ status: 'failed' })]), fix('1', 'done', [outcome({ options, change })])], 'f1', { option: 1, fromFix: '1' })).toBeNull();
      expect(choiceFor([fix('1', 'done', [outcome({ options })])], 'f9', { option: 1, fromFix: '1' })).toBeNull();
    });
  });

  it('refuses a project review of a branch that does not exist', async () => {
    const { service, session } = setup([repo()]);
    expect(await errorOf(() => service.startProject(session, 'Acme', 'App', 'gone', 'en'))).toEqual({ status: 400, code: 'unknown-branch' });
  });

  it('ends the session when GitHub refuses the user\'s token', async () => {
    const { service, session, revoked } = setup([repo()], { fail: 401 });
    expect(await errorOf(() => service.repositories(session))).toEqual({ status: 401, code: 'unauthorized' });
    expect(revoked).toEqual(['s1']);
  });

  it('answers 502 when GitHub fails otherwise', async () => {
    const { service, session, revoked } = setup([repo()], { fail: 500 });
    expect(await errorOf(() => service.repositories(session))).toEqual({ status: 502, code: 'github-unavailable' });
    expect(revoked).toEqual([]);
  });

  it('shows Lyzard\'s status on open pull requests and the install link', async () => {
    const { service, session, status } = setup([repo()]);
    const view = await service.view(session, 'Acme', 'App');
    expect(view.pulls[0]?.lyzard).toBe(status);
    expect(view.branches).toEqual(['main', 'develop']);
    expect(view.maxContextChars).toBe(1_200_000);
    const list = await service.repositories(session);
    expect(list.installUrl).toBe('https://github.com/apps/lyzard-dev/installations/new');
  });
});

describe('GitHubWeb', () => {
  const answers = new Map<string, unknown>();
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const key = String(url).replace('https://api.github.com', '');
    calls.push({ url: key, auth: new Headers(init?.headers).get('authorization') });
    if (!answers.has(key)) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(answers.get(key)), { status: 200 });
  }) as typeof fetch;
  const github = new GitHubWeb('Iv1.client', 'secret', 'https://api.example/v1/code-review/auth/github/callback', fetcher);

  it('lists installed repositories with the user\'s permission', async () => {
    answers.set('/user/installations?per_page=20', { installations: [{ id: 5 }] });
    answers.set('/user/installations/5/repositories?per_page=100&page=1', {
      repositories: [
        { name: 'b', owner: { login: 'acme' }, private: false, html_url: 'u', permissions: { pull: true } },
        { name: 'a', owner: { login: 'acme' }, private: true, html_url: 'u', default_branch: 'trunk', permissions: { maintain: true } },
      ],
    });
    const repos = await github.repositories('ghu_token');
    expect(repos.map((r) => [r.name, r.canWrite, r.defaultBranch, r.installationId])).toEqual([
      ['a', true, 'trunk', 5],
      ['b', false, 'main', 5],
    ]);
    expect(calls.every((call) => call.auth === 'Bearer ghu_token')).toBe(true);
  });

  it('puts the default branch first', async () => {
    answers.set('/repos/acme/a/branches?per_page=100&page=1', [{ name: 'zeta' }, { name: 'trunk' }, { name: 'alpha' }]);
    expect(await github.branches('ghu_token', { owner: 'acme', name: 'a', defaultBranch: 'trunk' } as WebRepo)).toEqual(['trunk', 'alpha', 'zeta']);
  });

  it('reports GitHub\'s status', async () => {
    const error = await github.pullRequests('ghu_token', { owner: 'acme', name: 'missing' } as WebRepo).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubStatusError);
    expect((error as GitHubStatusError).status).toBe(404);
  });

  it('renews a token, and tells a refusal from an outage', async () => {
    const sent: unknown[] = [];
    const answering = (status: number, body: unknown) =>
      new GitHubWeb('Iv1.client', 'secret', 'https://api.example/cb', (async (_url: string | URL, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch);
    const grant = { access_token: 'ghu_2', expires_in: 28_800, refresh_token: 'ghr_2', refresh_token_expires_in: 15_897_600 };
    expect(await answering(200, grant).refresh('ghr_1')).toEqual({ token: 'ghu_2', expiresIn: 28_800, refreshToken: 'ghr_2', refreshExpiresIn: 15_897_600 });
    expect(sent[0]).toEqual({ client_id: 'Iv1.client', client_secret: 'secret', grant_type: 'refresh_token', refresh_token: 'ghr_1' });
    await expect(answering(200, { error: 'bad_refresh_token' }).refresh('ghr_1')).rejects.toMatchObject({ refused: true });
    await expect(answering(502, {}).refresh('ghr_1')).rejects.toMatchObject({ refused: false });
  });

  it('builds the authorize URL with the backend callback', () => {
    const url = new URL(github.authorizeUrl('state-1'));
    expect(url.origin).toBe('https://github.com');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example/v1/code-review/auth/github/callback');
    expect(url.searchParams.get('state')).toBe('state-1');
  });
});
