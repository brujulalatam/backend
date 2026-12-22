import { Inject, Injectable, Logger } from '@nestjs/common';
import { AccessStore } from '@/access/access.store';
import type { CodeReviewConfig } from '@/config';
import { SessionsStore, type SessionContext } from '@/auth/sessions.store';
import { StateStore } from '@/bot/state.store';
import { ApiError, unauthorized } from '@/errors';
import { GitHubStatusError, type WebGitHub, findRepo } from '@/github/web-github';
import { QueueService } from '@/queue/queue.service';
import { type FixRequest, FixesStore } from '@/reports/fixes.store';
import { DEFAULT_PROJECT_MAX_CONTEXT_CHARS } from '@/reports/report';
import { ReportsStore } from '@/reports/reports.store';
import { CODE_REVIEW_CONFIG, WEB_GITHUB } from '@/tokens';
import type { Language, ProjectReport, ReportFix, RepositoryView, WebRepo } from '@/types';

/** Job types and keys the bot expects (src/jobs/catalog.ts in the bot repository). */
export const REVIEW_REQUEST_JOB = 'pr.review-request';
export const PROJECT_JOB_TYPE = 'repo.project';
export const prSerialKey = (owner: string, repo: string, number: number): string => `${owner}/${repo}#${number}`.toLowerCase();
export const projectSerialKey = (owner: string, repo: string): string => `project:${owner}/${repo}`.toLowerCase();
export const FIX_JOB_TYPE = 'repo.fix';
/** Fixes of one repository run one at a time: each starts from the branch head the previous one left. */
export const fixSerialKey = (owner: string, repo: string): string => `fix:${owner}/${repo}`.toLowerCase();

/**
 * What the dashboard's repository routes do. Every repository is looked up among the ones the user's own
 * GitHub token can see through the App's installations, so a user never reaches a repository they
 * cannot access or where Lyzard is not installed.
 */
@Injectable()
export class RepositoriesService {
  private readonly logger = new Logger('CodeReview');

  constructor(
    @Inject(CODE_REVIEW_CONFIG) private readonly config: CodeReviewConfig,
    @Inject(WEB_GITHUB) private readonly github: WebGitHub | null,
    private readonly sessions: SessionsStore,
    private readonly reports: ReportsStore,
    private readonly state: StateStore,
    private readonly queue: QueueService,
    private readonly fixes: FixesStore,
    private readonly access: AccessStore,
  ) {}

  async appSlug(): Promise<string> {
    return this.config.appSlug ?? (await this.state.latestAppSlug().catch(() => null)) ?? 'lyzard';
  }

  async repositories(session: SessionContext): Promise<{ repos: WebRepo[]; appSlug: string; installUrl: string }> {
    const [repos, appSlug] = await Promise.all([this.call(session, (github) => github.repositories(session.githubToken)), this.appSlug()]);
    return { repos, appSlug, installUrl: `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new` };
  }

  /** The repository, or 404 `not-found` when the user cannot see it or Lyzard is not installed there. */
  async repository(session: SessionContext, owner: string, name: string): Promise<WebRepo> {
    const repos = await this.call(session, (github) => github.repositories(session.githubToken));
    const repo = findRepo(repos, owner, name);
    if (!repo) throw new ApiError(404, 'not-found');
    return repo;
  }

  async view(session: SessionContext, owner: string, name: string): Promise<RepositoryView> {
    const repo = await this.repository(session, owner, name);
    const [branches, pulls, reports] = await Promise.all([
      this.call(session, (github) => github.branches(session.githubToken, repo)),
      this.call(session, (github) => github.pullRequests(session.githubToken, repo)),
      this.reports.list(repo.owner, repo.name),
    ]);
    const statuses = await this.state.pullStatuses(repo.owner, repo.name, pulls.map((pull) => pull.number));
    return {
      repo,
      branches,
      pulls: pulls.map((pull) => ({ ...pull, lyzard: statuses.get(pull.number) ?? null })),
      reports,
      maxContextChars: DEFAULT_PROJECT_MAX_CONTEXT_CHARS,
    };
  }

  /** Queues a manual review of a pull request (Lyzard's "Review" button). Needs write access. */
  async requestReview(session: SessionContext, owner: string, name: string, number: number): Promise<void> {
    const repo = await this.writableRepository(session, owner, name);
    await this.queue.enqueue({
      type: REVIEW_REQUEST_JOB,
      serialKey: prSerialKey(repo.owner, repo.name, number),
      coalesce: 'manual-review',
      maxAttempts: 3,
      payload: {
        installationId: repo.installationId,
        pr: { owner: repo.owner, repo: repo.name, number },
        request: { requestedBy: session.user.login, source: 'web' },
      },
    });
    this.logger.log(`pull request review requested from the dashboard: ${repo.owner}/${repo.name}#${number} by ${session.user.login}`);
  }

  /**
   * Starts a whole-project review of a branch. The repository's running or queued report is returned
   * instead when there is one (one project review per repository at a time, as in Lyzard).
   */
  async startProject(session: SessionContext, owner: string, name: string, branch: string, language: Language): Promise<ProjectReport> {
    const repo = await this.writableRepository(session, owner, name);
    const branches = await this.call(session, (github) => github.branches(session.githubToken, repo));
    if (!branches.includes(branch)) throw new ApiError(400, 'unknown-branch');
    const { report, created } = await this.reports.createUnlessActive(
      { owner: repo.owner, repo: repo.name, branch, requestedBy: session.user.login, language, installationId: repo.installationId },
      async (fresh, client) => {
        // Not retried: a project review spends real money, and a half-done one is better started again.
        await this.queue.enqueue(
          { type: PROJECT_JOB_TYPE, serialKey: projectSerialKey(repo.owner, repo.name), maxAttempts: 1, payload: { installationId: repo.installationId, reportId: fresh.id } },
          client,
        );
      },
    );
    if (created) {
      this.queue.events.emit('job');
      this.logger.log(`project review requested: ${repo.owner}/${repo.name}@${branch} by ${session.user.login} (report ${report.id})`);
    }
    return report;
  }

  /**
   * Asks Lyzard to fix one finding of a finished report, or all of them (those no fix covers yet). It
   * opens a pull request with the changes against the report's branch. Needs write access. A finding a
   * queued or running fix already covers returns that fix.
   */
  async startFix(session: SessionContext, owner: string, name: string, reportId: string, request: FixRequest): Promise<ReportFix> {
    const repo = await this.writableRepository(session, owner, name);
    const stored = await this.reports.getForRepo(repo.owner, repo.name, reportId);
    if (!stored) throw new ApiError(404, 'not-found');
    const report = stored.report;
    if (report.status !== 'done' || !report.result) throw new ApiError(409, 'report-not-done');
    if (request.scope === 'finding' && !report.result.findings.some((finding) => finding.id === request.findingId)) {
      throw new ApiError(404, 'unknown-finding');
    }
    const { fix, created } = await this.fixes.create(
      { report, request, requestedBy: session.user.login, installationId: repo.installationId },
      async (fresh, client) => {
        // Not retried: a fix spends real money, and a half-done one is better asked for again.
        await this.queue.enqueue(
          { type: FIX_JOB_TYPE, serialKey: fixSerialKey(repo.owner, repo.name), maxAttempts: 1, payload: { installationId: repo.installationId, fixId: fresh.id } },
          client,
        );
      },
    );
    if (!fix) throw new ApiError(409, request.scope === 'finding' && request.pick ? 'choice-unavailable' : 'nothing-to-fix');
    if (created) {
      this.queue.events.emit('job');
      this.logger.log(`fix requested: ${repo.owner}/${repo.name} report ${report.id}, ${fix.findingIds.length} finding(s), by ${session.user.login} (fix ${fix.id})`);
    }
    return fix;
  }

  /**
   * The repository of a job someone asks for. Being approved is not enough: Lyzard must be installed there by
   * someone approved, as for webhooks, or a collaborator would open a stranger's account to it.
   */
  private async writableRepository(session: SessionContext, owner: string, name: string): Promise<WebRepo> {
    const repo = await this.repository(session, owner, name);
    if (!repo.canWrite) throw new ApiError(403, 'no-write');
    if (!(await this.access.installationEnabled(repo.installationId))) throw new ApiError(403, 'installation-not-approved');
    return repo;
  }

  /**
   * Runs a GitHub call with the user's token. A 401 means the token expired or was revoked: the session
   * ends and the dashboard signs in again. Other GitHub failures answer 502 `github-unavailable`.
   */
  private async call<T>(session: SessionContext, run: (github: WebGitHub) => Promise<T>): Promise<T> {
    if (!this.github) throw new ApiError(503, 'not-configured');
    try {
      return await run(this.github);
    } catch (error) {
      if (error instanceof GitHubStatusError && error.status === 401) {
        await this.sessions.revoke(session.sessionId);
        throw unauthorized();
      }
      if (error instanceof GitHubStatusError && error.status === 404) throw new ApiError(404, 'not-found');
      this.logger.warn(`GitHub call failed: ${(error as Error).message}`);
      throw new ApiError(502, 'github-unavailable');
    }
  }
}
