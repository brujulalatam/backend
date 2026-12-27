import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApiError, pageOf, type PageWindow } from '@brujula/http';
import { AccessStore } from '@/access/access.store';
import type { CodeReviewConfig } from '@/config';
import { SessionsStore, type SessionContext } from '@/auth/sessions.store';
import { StateStore } from '@/bot/state.store';
import { GitHubStatusError, type WebGitHub, findRepo } from '@/github/web-github';
import type { QueuedReview, RepositoriesPage } from '@/modules/repositories/repositories.interfaces';
import { QueueService } from '@/queue/queue.service';
import { DEFAULT_PROJECT_MAX_CONTEXT_CHARS } from '@/reports/report';
import { ReportsStore } from '@/reports/reports.store';
import { CODE_REVIEW_CONFIG, WEB_GITHUB } from '@/tokens';
import type { RepositoryView, WebRepo } from '@/types';

/** Job type and key the bot expects (src/jobs/catalog.ts in the bot repository). */
export const REVIEW_REQUEST_JOB = 'pr.review-request';
export const prSerialKey = (owner: string, repo: string, number: number): string => `${owner}/${repo}#${number}`.toLowerCase();

/**
 * Every repository is looked up among the ones the person's own GitHub token can see through the App's
 * installations, so nobody reaches one they cannot see or where Lyzard is not installed.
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
    private readonly access: AccessStore,
  ) {}

  async appSlug(): Promise<string> {
    return this.config.appSlug ?? (await this.state.latestAppSlug().catch(() => null)) ?? 'lyzard';
  }

  async list(session: SessionContext, window: PageWindow): Promise<RepositoriesPage> {
    const [repos, appSlug] = await Promise.all([this.call(session, (github) => github.repositories(session.githubToken)), this.appSlug()]);
    return {
      ...pageOf(repos.slice(window.offset, window.offset + window.limit), repos.length, window),
      appSlug,
      installUrl: `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new`,
    };
  }

  /** The repository, unless the person cannot see it or Lyzard is not installed there. */
  async repository(session: SessionContext, owner: string, name: string): Promise<WebRepo> {
    const repos = await this.call(session, (github) => github.repositories(session.githubToken));
    const repo = findRepo(repos, owner, name);
    if (!repo) throw new ApiError('repository_not_found');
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
  async requestReview(session: SessionContext, owner: string, name: string, number: number): Promise<QueuedReview> {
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
    return { owner: repo.owner, repo: repo.name, number, status: 'queued' };
  }

  async branches(session: SessionContext, repo: WebRepo): Promise<string[]> {
    return this.call(session, (github) => github.branches(session.githubToken, repo));
  }

  /**
   * The repository of a job someone asks for. Being approved is not enough: Lyzard must be installed there by
   * someone approved, as for webhooks, or a collaborator would open a stranger's account to it.
   */
  async writableRepository(session: SessionContext, owner: string, name: string): Promise<WebRepo> {
    const repo = await this.repository(session, owner, name);
    if (!repo.canWrite) throw new ApiError('repository_read_only');
    if (!(await this.access.installationEnabled(repo.installationId))) throw new ApiError('installation_not_approved');
    return repo;
  }

  /**
   * Runs a GitHub call with the person's token. A 401 means the token expired or was revoked: the session ends
   * and they sign in again.
   */
  private async call<T>(session: SessionContext, run: (github: WebGitHub) => Promise<T>): Promise<T> {
    if (!this.github) throw new ApiError('not_configured');
    return run(this.github).catch((error: unknown) => this.refused(session, error));
  }

  private async refused(session: SessionContext, error: unknown): Promise<never> {
    const status = error instanceof GitHubStatusError ? error.status : 0;
    if (status === 401) {
      await this.sessions.revoke(session.sessionId);
      throw new ApiError('github_session_required');
    }
    if (status === 404) throw new ApiError('repository_not_found');
    this.logger.warn(`GitHub call failed: ${(error as Error).message}`);
    throw new ApiError('github_unavailable', { cause: error });
  }
}
