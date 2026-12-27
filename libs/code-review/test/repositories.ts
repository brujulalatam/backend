import { AccessStore } from '@/access/access.store';
import { SessionsStore } from '@/auth/sessions.store';
import { StateStore } from '@/bot/state.store';
import { GitHubStatusError } from '@/github/web-github';
import { type EnqueueInput, QueueService } from '@/queue/queue.service';
import { AnchorService } from '@/reports/anchor.service';
import { type CreateFixResult, FixesStore, type NewFix } from '@/reports/fixes.store';
import { ReportsStore } from '@/reports/reports.store';
import type { AccessStatus, ProjectReport, PullStatus, ReportFix, WebPull, WebRepo } from '@/types';
import { type CallOptions, person, testApi, type TestApi } from '@test/app';

export const REPORT = '20261221000000000-abcdef';
export const FIX = '20261221000001000-123456';
const AT = '2026-12-21T00:00:00.000Z';

export const repository = (overrides: Partial<WebRepo> = {}): WebRepo => ({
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

const PULL: WebPull = {
  number: 7,
  title: 'Fix',
  author: 'ana',
  headRef: 'fix',
  draft: false,
  updatedAt: AT,
  htmlUrl: 'https://github.com/Acme/App/pull/7',
};

export const pullStatus = (overrides: Partial<PullStatus> = {}): PullStatus => ({
  owner: 'Acme',
  repo: 'App',
  number: 7,
  headSha: 'abc',
  review: null,
  openFindings: { critical: 0, major: 1, minor: 0, nit: 0 },
  reviewingSha: null,
  paused: false,
  ciFailures: 0,
  commentId: null,
  commentUrl: null,
  anchor: null,
  updatedAt: AT,
  ...overrides,
});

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

export const projectReport = (overrides: Partial<ProjectReport> = {}): ProjectReport => ({
  id: REPORT,
  owner: 'Acme',
  repo: 'App',
  branch: 'main',
  sha: 'a'.repeat(40),
  requestedBy: 'ana',
  language: 'es',
  status: 'done',
  progress: null,
  createdAt: AT,
  finishedAt: '2026-12-21T00:10:00.000Z',
  error: null,
  coverage: null,
  result: { summary: 's', architecture: 'a', strengths: [], risk: 'high', findings: [finding('f1'), finding('f2')], recommendations: [] },
  usage: null,
  anchor: null,
  ...overrides,
});

export const reportFix = (overrides: Partial<ReportFix> = {}): ReportFix => ({
  id: FIX,
  reportId: REPORT,
  owner: 'Acme',
  repo: 'App',
  scope: 'all',
  findingIds: ['f1', 'f2'],
  status: 'queued',
  requestedBy: 'ana',
  language: 'es',
  createdAt: AT,
  finishedAt: null,
  error: null,
  progress: null,
  pull: null,
  outcomes: [],
  usage: null,
  choice: null,
  ...overrides,
});

export interface ReviewApiOptions {
  repos?: WebRepo[];
  /** The status GitHub fails with. */
  fail?: number;
  report?: ProjectReport;
  /** A report that is already running. */
  active?: ProjectReport;
  nothingToFix?: boolean;
  /** The installations somebody approved. */
  enabled?: number[];
  /** Of Ana, who makes the calls. */
  status?: AccessStatus;
}

export interface ReviewApi extends TestApi {
  /** Calls as Ana. */
  ana: CallOptions;
  jobs: EnqueueInput[];
  fixRequests: NewFix[];
  newReports: unknown[];
  revoked: string[];
}

/** The API over a GitHub and stores that live in memory: Ana sees Acme/App, which has one finished report. */
export async function reviewApi(options: ReviewApiOptions = {}): Promise<ReviewApi> {
  const jobs: EnqueueInput[] = [];
  const fixRequests: NewFix[] = [];
  const newReports: unknown[] = [];
  const revoked: string[] = [];
  const report = options.report ?? projectReport();
  const ours = (owner: string, name: string) => owner === report.owner && name === report.repo;
  const api = await testApi({
    config: { appSlug: null },
    people: { 'token-of-ana': person(1, 'ana', options.status) },
    github: {
      repositories: async () => {
        if (options.fail) throw new GitHubStatusError(options.fail, '/user/installations');
        return options.repos ?? [repository()];
      },
      branches: async () => ['main', 'develop'],
      pullRequests: async () => [PULL],
    },
    replace: [
      [SessionsStore, { revoke: async (id: string) => void revoked.push(id) }],
      [AccessStore, { installationEnabled: async (id: number) => (options.enabled ?? [42]).includes(id) }],
      [StateStore, { pullStatuses: async () => new Map([[7, pullStatus()]]), latestAppSlug: async () => 'lyzard-dev' }],
      [QueueService, { enqueue: async (job: EnqueueInput) => (jobs.push(job), { id: '1', coalesced: false, duplicate: false }), events: { emit: () => true } }],
      [AnchorService, { check: async () => 'verified' }],
      [
        ReportsStore,
        {
          list: async (owner: string, name: string) => (ours(owner, name) ? [report] : []),
          getForRepo: async (owner: string, name: string, id: string) =>
            ours(owner, name) && id === report.id ? { report, ledgerKey: null, installationId: 42 } : null,
          createUnlessActive: async (input: Partial<ProjectReport>, onCreate: (fresh: ProjectReport, client: unknown) => Promise<void>) => {
            if (options.active) return { report: options.active, created: false };
            newReports.push(input);
            const { branch = '', language = 'en' } = input;
            const fresh = projectReport({ branch, language, status: 'queued', result: null, finishedAt: null });
            await onCreate(fresh, {});
            return { report: fresh, created: true };
          },
        },
      ],
      [
        FixesStore,
        {
          list: async (id: string) => (id === report.id ? [reportFix()] : []),
          create: async (input: NewFix, onCreate: (fix: ReportFix, client: unknown) => Promise<void>): Promise<CreateFixResult> => {
            fixRequests.push(input);
            if (options.nothingToFix) return { fix: null, created: false };
            const { request } = input;
            const fix = reportFix(request.scope === 'finding' ? { scope: 'finding', findingIds: [request.findingId] } : {});
            await onCreate(fix, {});
            return { fix, created: true };
          },
        },
      ],
    ],
  });
  return Object.assign(api, { ana: { token: 'token-of-ana' }, jobs, fixRequests, newReports, revoked });
}
