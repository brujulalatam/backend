import { Body, Controller, Get, Headers, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AnchorService } from '@/api/anchor.service';
import { RepositoriesService } from '@/api/repositories.service';
import { SessionGuard } from '@/auth/session.guard';
import type { SessionContext } from '@/auth/sessions.store';
import { notFound, unauthorized } from '@/errors';
import type { ApiRequest } from '@/http';
import { FixesStore } from '@/reports/fixes.store';
import { REPORT_ID } from '@/reports/report';
import { ReportsStore } from '@/reports/reports.store';
import type { AnchorCheck, Language, ProjectReport, ProjectStatus, ReportFix, RepositoryView, WebRepo, WebUser } from '@/types';
import { parse } from '@/validation';

const OWNER = /^[A-Za-z0-9-]{1,39}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const PULL = /^\d{1,9}$/;

const ProjectSchema = z.object({ branch: z.string().min(1).max(255), language: z.enum(['en', 'es']).optional() });
/** Without `findingId`, every finding of the report that no fix covers yet. */
/**
 * `option` (1 to 3) or `apply` picks from the finding's outcome, so they need its `findingId` and the
 * fix that outcome came from (`fromFix`, the one the page showed).
 */
const FixSchema = z
  .object({
    findingId: z.string().min(1).max(100).optional(),
    option: z.number().int().min(1).max(3).optional(),
    apply: z.literal(true).optional(),
    fromFix: z.string().regex(REPORT_ID).optional(),
  })
  .refine(
    (body) =>
      body.option === undefined && body.apply === undefined
        ? body.fromFix === undefined
        : body.findingId !== undefined && body.fromFix !== undefined && (body.option === undefined || body.apply === undefined),
    { message: 'option and apply need a findingId and fromFix, and only one of them' },
  );

function repoParams(owner: string, repo: string): void {
  if (!OWNER.test(owner) || !NAME.test(repo)) throw notFound();
}

function session(request: ApiRequest): SessionContext {
  if (!request.codeReview) throw unauthorized();
  return request.codeReview;
}

/** Spanish when the browser asked for it first, else English (Lyzard's `languageFromHeader`). */
export function languageFromHeader(header: string | undefined): Language {
  const first = (header ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
  return first.startsWith('es') ? 'es' : 'en';
}

/** `/v1/code-review/*`: the dashboard's code review data (Contract B in docs/ARCHITECTURE.md). */
@Controller('v1/code-review')
@UseGuards(SessionGuard)
export class CodeReviewController {
  constructor(
    private readonly repositories: RepositoriesService,
    private readonly reports: ReportsStore,
    private readonly anchors: AnchorService,
    private readonly fixes: FixesStore,
  ) {}

  @Get('me')
  me(@Req() request: ApiRequest): { user: WebUser } {
    return { user: session(request).user };
  }

  @Get('repos')
  repos(@Req() request: ApiRequest): Promise<{ repos: WebRepo[]; appSlug: string; installUrl: string }> {
    return this.repositories.repositories(session(request));
  }

  @Get('repos/:owner/:repo')
  repository(@Req() request: ApiRequest, @Param('owner') owner: string, @Param('repo') repo: string): Promise<RepositoryView> {
    repoParams(owner, repo);
    return this.repositories.view(session(request), owner, repo);
  }

  @Post('repos/:owner/:repo/pulls/:number/review')
  @HttpCode(202)
  async review(
    @Req() request: ApiRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('number') number: string,
  ): Promise<{ status: 'queued' }> {
    repoParams(owner, repo);
    if (!PULL.test(number) || Number(number) < 1) throw notFound();
    await this.repositories.requestReview(session(request), owner, repo, Number(number));
    return { status: 'queued' };
  }

  @Post('repos/:owner/:repo/projects')
  @HttpCode(202)
  async project(
    @Req() request: ApiRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Body() body: unknown,
    @Headers('accept-language') acceptLanguage: string | undefined,
  ): Promise<{ reportId: string; status: ProjectStatus }> {
    repoParams(owner, repo);
    const { branch, language } = parse(ProjectSchema, body);
    const report = await this.repositories.startProject(session(request), owner, repo, branch, language ?? languageFromHeader(acceptLanguage));
    return { reportId: report.id, status: report.status };
  }

  @Get('repos/:owner/:repo/reports/:id')
  async report(
    @Req() request: ApiRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('id') id: string,
  ): Promise<{ report: ProjectReport; anchor: AnchorCheck; fixes: ReportFix[] }> {
    repoParams(owner, repo);
    if (!REPORT_ID.test(id)) throw notFound();
    const found = await this.repositories.repository(session(request), owner, repo);
    const stored = await this.reports.getForRepo(found.owner, found.name, id);
    if (!stored) throw notFound();
    const [anchor, fixes] = await Promise.all([this.anchors.check(stored), this.fixes.list(stored.report.id)]);
    return { report: stored.report, anchor, fixes };
  }

  @Post('repos/:owner/:repo/reports/:id/fixes')
  @HttpCode(202)
  async fix(
    @Req() request: ApiRequest,
    @Param('owner') owner: string,
    @Param('repo') repo: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ fix: ReportFix }> {
    repoParams(owner, repo);
    if (!REPORT_ID.test(id)) throw notFound();
    const { findingId, option, apply, fromFix } = parse(FixSchema, body ?? {});
    const pick = fromFix === undefined ? undefined : option !== undefined ? { option, fromFix } : apply ? ({ apply: true, fromFix } as const) : undefined;
    const fix = await this.repositories.startFix(session(request), owner, repo, id, findingId ? { scope: 'finding', findingId, ...(pick ? { pick } : {}) } : { scope: 'all' });
    return { fix };
  }
}
