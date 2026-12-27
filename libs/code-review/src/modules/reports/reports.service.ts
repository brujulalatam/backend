import { Injectable, Logger } from '@nestjs/common';
import { ApiError, type Page, pageOf, type PageWindow } from '@brujula/http';
import type { SessionContext } from '@/auth/sessions.store';
import type { NewReportRequest, ReportView } from '@/modules/reports/reports.interfaces';
import { RepositoriesService } from '@/modules/repositories/repositories.service';
import { QueueService } from '@/queue/queue.service';
import { AnchorService } from '@/reports/anchor.service';
import { FixesStore, type FixRequest } from '@/reports/fixes.store';
import { ReportsStore, type StoredReport } from '@/reports/reports.store';
import type { ProjectReport, ReportFix, WebRepo } from '@/types';

/** Job types and keys the bot expects (src/jobs/catalog.ts in the bot repository). */
export const PROJECT_JOB_TYPE = 'repo.project';
export const projectSerialKey = (owner: string, repo: string): string => `project:${owner}/${repo}`.toLowerCase();
export const FIX_JOB_TYPE = 'repo.fix';
/** Fixes of one repository run one at a time: each starts from the branch head the previous one left. */
export const fixSerialKey = (owner: string, repo: string): string => `fix:${owner}/${repo}`.toLowerCase();

@Injectable()
export class ReportsService {
  private readonly logger = new Logger('Reports');

  constructor(
    private readonly repositories: RepositoriesService,
    private readonly reports: ReportsStore,
    private readonly fixes: FixesStore,
    private readonly anchors: AnchorService,
    private readonly queue: QueueService,
  ) {}

  async list(session: SessionContext, owner: string, name: string, window: PageWindow): Promise<Page<ProjectReport>> {
    const repo = await this.repositories.repository(session, owner, name);
    return paginate(await this.reports.list(repo.owner, repo.name), window);
  }

  /**
   * Starts the review of a whole branch, unless the repository already has one queued or running: that one is
   * returned then, whatever its branch.
   */
  async create(session: SessionContext, owner: string, name: string, request: NewReportRequest): Promise<ProjectReport> {
    const repo = await this.repositories.writableRepository(session, owner, name);
    const branches = await this.repositories.branches(session, repo);
    if (!branches.includes(request.branch)) throw new ApiError('branch_not_found');
    const { installationId } = repo;
    const { report, created } = await this.reports.createUnlessActive(
      { ...request, owner: repo.owner, repo: repo.name, requestedBy: session.user.login, installationId },
      async (fresh, client) => {
        // Not retried: a review of a project spends real money, and a half-done one is better started again.
        const serialKey = projectSerialKey(repo.owner, repo.name);
        await this.queue.enqueue({ type: PROJECT_JOB_TYPE, serialKey, maxAttempts: 1, payload: { installationId, reportId: fresh.id } }, client);
      },
    );
    if (created) this.queued(`report ${report.id} of ${repo.owner}/${repo.name}@${request.branch} asked for by ${session.user.login}`);
    return report;
  }

  async get(session: SessionContext, owner: string, name: string, id: string): Promise<ReportView> {
    const repo = await this.repositories.repository(session, owner, name);
    const stored = await this.stored(repo, id);
    const [anchor, fixes] = await Promise.all([this.anchors.check(stored), this.fixes.list(id)]);
    return { report: stored.report, anchor, fixes };
  }

  async listFixes(session: SessionContext, owner: string, name: string, id: string, window: PageWindow): Promise<Page<ReportFix>> {
    const { fixes } = await this.get(session, owner, name, id);
    return paginate(fixes, window);
  }

  async getFix(session: SessionContext, owner: string, name: string, id: string, fixId: string): Promise<ReportFix> {
    const { fixes } = await this.get(session, owner, name, id);
    const fix = fixes.find((one) => one.id === fixId);
    if (!fix) throw new ApiError('fix_not_found');
    return fix;
  }

  /** One finding of a finished report, or every one nothing covers yet. What is already being fixed is not queued twice. */
  async createFix(session: SessionContext, owner: string, name: string, id: string, request: FixRequest): Promise<ReportFix> {
    const repo = await this.repositories.writableRepository(session, owner, name);
    const { report } = await this.stored(repo, id);
    if (report.status !== 'done' || !report.result) throw new ApiError('report_not_done');
    const known = request.scope === 'all' || report.result.findings.some((finding) => finding.id === request.findingId);
    if (!known) throw new ApiError('finding_not_found');
    const { installationId } = repo;
    const { fix, created } = await this.fixes.create({ report, request, requestedBy: session.user.login, installationId }, async (fresh, client) => {
      // Not retried, for the same reason as a report.
      const serialKey = fixSerialKey(repo.owner, repo.name);
      await this.queue.enqueue({ type: FIX_JOB_TYPE, serialKey, maxAttempts: 1, payload: { installationId, fixId: fresh.id } }, client);
    });
    if (!fix) throw new ApiError(request.scope === 'finding' && request.pick ? 'choice_unavailable' : 'nothing_to_fix');
    if (created) this.queued(`fix ${fix.id} of report ${report.id}, ${fix.findingIds.length} finding(s), asked for by ${session.user.login}`);
    return fix;
  }

  private async stored(repo: WebRepo, id: string): Promise<StoredReport> {
    const stored = await this.reports.getForRepo(repo.owner, repo.name, id);
    if (!stored) throw new ApiError('report_not_found');
    return stored;
  }

  private queued(what: string): void {
    this.queue.events.emit('job');
    this.logger.log(what);
  }
}

/** A page of a list that is already whole in memory. */
function paginate<T>(items: T[], window: PageWindow): Page<T> {
  return pageOf(items.slice(window.offset, window.offset + window.limit), items.length, window);
}
