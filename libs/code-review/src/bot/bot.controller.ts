import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AccessStore } from '@/access/access.store';
import { type SessionKeys, deriveSessionKeys } from '@/auth/crypto';
import { GrantsStore, type UserToken } from '@/auth/grants.store';
import { BotAuthGuard } from '@/bot/bot-auth.guard';
import { StateStore } from '@/bot/state.store';
import type { CodeReviewConfig } from '@/config';
import { ApiError, notConfigured, notFound } from '@/errors';
import type { WebGitHub } from '@/github/web-github';
import type { ApiRequest, ApiResponse } from '@/http';
import { waitForJob } from '@/queue/long-poll';
import { QueueService } from '@/queue/queue.service';
import { FIX_ID, FixesStore } from '@/reports/fixes.store';
import { REPORT_ID } from '@/reports/report';
import { ReportsStore } from '@/reports/reports.store';
import { CODE_REVIEW_CONFIG, WEB_GITHUB } from '@/tokens';
import type { ProjectReport, PullStatus, ReportFix } from '@/types';
import { parse } from '@/validation';

const JOB_ID = /^\d{1,18}$/;
const text = (max: number) => z.string().min(1).max(max);
const object = z.record(z.string(), z.unknown());

const NextSchema = z.object({ worker: text(200), waitMs: z.number().int().min(0).max(60_000).default(25_000) });
const LeaseSchema = z.object({ leaseToken: text(100) });
const FailSchema = z.object({ leaseToken: text(100), error: z.string().max(10_000).default(''), retry: z.boolean().default(true) });
const EnqueueSchema = z.object({
  type: z.string().regex(/^[a-z][a-z0-9.-]{1,63}$/),
  payload: object,
  serialKey: text(300).nullish(),
  coalesce: text(100).nullish(),
  delayMs: z.number().int().min(0).max(86_400_000).optional(),
  debounce: z.boolean().optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
  dedupeKey: text(500).nullish(),
});
const ReportSchema = z
  .object({
    id: z.string().regex(REPORT_ID),
    owner: text(100),
    repo: text(100),
    branch: text(300),
    status: z.enum(['queued', 'running', 'done', 'failed']),
  })
  .passthrough();
const SaveReportSchema = z.object({ report: ReportSchema, ledgerKey: z.string().regex(/^[0-9a-f]{64}$/).optional() });
/** A change Lyzard prepared for a person to apply: what is shown, and exactly what would be committed. */
const PreparedChangeSchema = z.object({
  diff: z.string().min(1).max(20_000),
  edits: z
    .array(z.object({ path: text(500), find: z.string().max(30_000), replace: z.string().max(30_000) }))
    .min(1)
    .max(20)
    .refine((edits) => edits.reduce((total, edit) => total + edit.find.length + edit.replace.length, 0) <= 60_000, 'the edits are too large'),
});
const FixSchema = z
  .object({
    id: z.string().regex(FIX_ID),
    reportId: z.string().regex(REPORT_ID),
    owner: text(100),
    repo: text(100),
    status: z.enum(['queued', 'running', 'done', 'failed']),
    pull: z.object({ number: z.number().int().min(1), url: z.string().url().max(500), branch: text(255) }).nullable().default(null),
    outcomes: z
      .array(
        z.object({
          findingId: text(100),
          status: z.enum(['fixed', 'human', 'not-a-problem', 'failed']),
          note: z.string().max(2000),
          options: z.array(z.object({ title: z.string().min(1).max(200), detail: z.string().max(800) })).min(1).max(3).optional(),
          change: PreparedChangeSchema.optional(),
        }),
      )
      .max(1000)
      .default([]),
  })
  .passthrough();
const SaveFixSchema = z.object({ fix: FixSchema });
const RoutingSchema = z.object({ scope: text(300), stats: object, revision: z.number().int().min(0) });
const SpendSchema = z.object({ usd: z.number().finite().min(0).max(10_000) });
const ThrottleSchema = z.object({ key: text(300), intervalMs: z.number().int().min(1).max(30 * 86_400_000) });
const ReleaseSchema = z.object({ key: text(300) });
const SeveritySchema = z.object({ critical: z.number().int().min(0), major: z.number().int().min(0), minor: z.number().int().min(0), nit: z.number().int().min(0) });
const PullStatusSchema = z
  .object({ owner: text(100), repo: text(100), number: z.number().int().positive(), openFindings: SeveritySchema, updatedAt: z.string() })
  .passthrough();
const WorkerSchema = z.object({
  worker: text(200),
  appSlug: z.string().max(100),
  model: z.string().max(100),
  ledger: z.string().max(100),
  concurrency: z.number().int().min(0),
  running: z.number().int().min(0),
  startedAt: z.string().max(40),
  version: z.string().max(40),
});

function jobId(id: string): string {
  if (!JOB_ID.test(id)) throw notFound();
  return id;
}

function userId(id: string): string {
  if (!/^[1-9]\d{0,14}$/.test(id)) throw notFound();
  return id;
}

const leaseLost = () => new ApiError(409, 'lease-lost');

/**
 * `/v1/bot/*`: the bot's only way in (Contract C, docs/bot-api.md). Jobs are leased with a long poll and
 * kept with heartbeats; every piece of state the bot used to keep on disk is read and written here.
 */
@Controller('v1/bot')
@UseGuards(BotAuthGuard)
export class BotController {
  private readonly keys: SessionKeys | null;

  constructor(
    @Inject(CODE_REVIEW_CONFIG) config: CodeReviewConfig,
    @Inject(WEB_GITHUB) private readonly github: WebGitHub | null,
    private readonly grants: GrantsStore,
    private readonly queue: QueueService,
    private readonly reports: ReportsStore,
    private readonly fixes: FixesStore,
    private readonly state: StateStore,
    private readonly access: AccessStore,
  ) {
    this.keys = config.sessionSecret ? deriveSessionKeys(config.sessionSecret) : null;
  }

  /**
   * The GitHub token of a person who signed in to the dashboard, by numeric id, for the pull request they
   * just asked Lyzard to open. 404 `not-authorized` when there is none: the bot opens it as itself then.
   */
  @Post('users/:id/token')
  @HttpCode(200)
  async userToken(@Param('id') id: string, @Res({ passthrough: true }) response: ApiResponse): Promise<UserToken> {
    if (!this.github || !this.keys) throw notConfigured();
    response.setHeader('cache-control', 'no-store');
    const granted = await this.grants.token(Number(userId(id)), this.github, this.keys);
    if (!granted) throw new ApiError(404, 'not-authorized');
    return granted;
  }

  /** The installations Lyzard works for; the bot's sweeps skip every other one. */
  @Get('installations')
  async installations(): Promise<{ enabled: number[] }> {
    return { enabled: await this.access.enabledInstallations() };
  }

  /** 200 `{ job }`, or 204 when nothing was due within `waitMs` (at most 25 s). */
  @Post('jobs/next')
  async next(@Body() body: unknown, @Req() request: ApiRequest, @Res() response: ApiResponse): Promise<void> {
    const { worker, waitMs } = parse(NextSchema, body);
    const abort = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) abort.abort();
    });
    request.on('aborted', () => abort.abort());
    const job = await waitForJob(this.queue, worker, waitMs, abort.signal);
    if (job && abort.signal.aborted) {
      // The bot hung up before it could get the job: give it back without counting the attempt.
      await this.queue.release(job.id, job.leaseToken);
      return;
    }
    if (!job) {
      if (!response.headersSent && !abort.signal.aborted) response.status(204).end();
      return;
    }
    response.status(200).json({ job });
  }

  @Post('jobs/:id/heartbeat')
  @HttpCode(200)
  async heartbeat(@Param('id') id: string, @Body() body: unknown): Promise<{ leaseExpiresAt: string }> {
    const { leaseToken } = parse(LeaseSchema, body);
    const leaseExpiresAt = await this.queue.heartbeat(jobId(id), leaseToken);
    if (!leaseExpiresAt) throw leaseLost();
    return { leaseExpiresAt };
  }

  @Post('jobs/:id/complete')
  @HttpCode(200)
  async complete(@Param('id') id: string, @Body() body: unknown): Promise<{ status: 'done' }> {
    const { leaseToken } = parse(LeaseSchema, body);
    if (!(await this.queue.complete(jobId(id), leaseToken))) throw leaseLost();
    return { status: 'done' };
  }

  @Post('jobs/:id/fail')
  @HttpCode(200)
  async fail(@Param('id') id: string, @Body() body: unknown): Promise<{ status: string; runAfter: string | null }> {
    const { leaseToken, error, retry } = parse(FailSchema, body);
    const outcome = await this.queue.fail(jobId(id), leaseToken, error, retry);
    if (!outcome) throw leaseLost();
    return outcome;
  }

  /** Follow-up jobs the bot derives from a delivery (reviews, merges, CI fixes, ...). */
  @Post('jobs')
  @HttpCode(201)
  async enqueue(@Body() body: unknown): Promise<{ id: string; coalesced: boolean; duplicate: boolean }> {
    return this.queue.enqueue(parse(EnqueueSchema, body));
  }

  /** Queue counts and live workers, for operators. */
  @Get('status')
  async status(): Promise<{ jobs: Awaited<ReturnType<QueueService['stats']>>; workers: Awaited<ReturnType<StateStore['workers']>> }> {
    const [jobs, workers] = await Promise.all([this.queue.stats(), this.state.workers()]);
    return { jobs, workers };
  }

  @Get('reports/:id')
  async report(@Param('id') id: string): Promise<{ report: ProjectReport }> {
    if (!REPORT_ID.test(id)) throw notFound();
    const stored = await this.reports.get(id);
    if (!stored) throw notFound();
    return { report: stored.report };
  }

  @Put('reports/:id')
  @HttpCode(200)
  async saveReport(@Param('id') id: string, @Body() body: unknown): Promise<{ status: 'saved' }> {
    const { report, ledgerKey } = parse(SaveReportSchema, body);
    if (report.id !== id) throw new ApiError(400, 'id-mismatch');
    const outcome = await this.reports.save(report as unknown as ProjectReport, ledgerKey ?? null);
    if (outcome === 'not-found') throw notFound();
    if (outcome === 'finished') throw new ApiError(409, 'report-finished');
    if (outcome === 'mismatch') throw new ApiError(409, 'repository-mismatch');
    return { status: 'saved' };
  }

  /** A fix with the report it fixes, which the bot needs to find the findings. */
  @Get('fixes/:id')
  async fix(@Param('id') id: string): Promise<{ fix: ReportFix; report: ProjectReport }> {
    if (!FIX_ID.test(id)) throw notFound();
    const stored = await this.fixes.get(id);
    if (!stored) throw notFound();
    const report = await this.reports.get(stored.fix.reportId);
    if (!report) throw notFound();
    return { fix: stored.fix, report: report.report };
  }

  @Put('fixes/:id')
  @HttpCode(200)
  async saveFix(@Param('id') id: string, @Body() body: unknown): Promise<{ status: 'saved' }> {
    const { fix } = parse(SaveFixSchema, body);
    if (fix.id !== id) throw new ApiError(400, 'id-mismatch');
    const outcome = await this.fixes.save(fix as unknown as ReportFix);
    if (outcome === 'not-found') throw notFound();
    if (outcome === 'finished') throw new ApiError(409, 'fix-finished');
    if (outcome === 'mismatch') throw new ApiError(409, 'repository-mismatch');
    return { status: 'saved' };
  }

  @Get('routing')
  async routing(@Query('scope') scope: string | undefined): Promise<{ stats: unknown; revision: number }> {
    return this.state.getRouting(parse(text(300), scope));
  }

  @Put('routing')
  @HttpCode(200)
  async putRouting(@Body() body: unknown): Promise<{ revision: number }> {
    const { scope, stats, revision } = parse(RoutingSchema, body);
    if (!(await this.state.putRouting(scope, stats, revision))) throw new ApiError(409, 'revision-mismatch');
    return { revision: revision + 1 };
  }

  @Get('spend')
  async spend(): Promise<{ day: string; spentUsd: number }> {
    return this.state.spendToday();
  }

  @Post('spend')
  @HttpCode(200)
  async addSpend(@Body() body: unknown): Promise<{ day: string; spentUsd: number }> {
    return this.state.addSpend(parse(SpendSchema, body).usd);
  }

  @Post('throttles/claim')
  @HttpCode(200)
  async claim(@Body() body: unknown): Promise<{ claimed: boolean }> {
    const { key, intervalMs } = parse(ThrottleSchema, body);
    return { claimed: await this.state.claimThrottle(key, intervalMs) };
  }

  @Post('throttles/release')
  @HttpCode(204)
  async release(@Body() body: unknown): Promise<void> {
    await this.state.releaseThrottle(parse(ReleaseSchema, body).key);
  }

  @Put('pulls/status')
  @HttpCode(204)
  async pullStatus(@Body() body: unknown): Promise<void> {
    await this.state.putPullStatus(parse(PullStatusSchema, body) as unknown as PullStatus);
  }

  @Post('workers/heartbeat')
  @HttpCode(204)
  async workerHeartbeat(@Body() body: unknown): Promise<void> {
    await this.state.workerHeartbeat(parse(WorkerSchema, body));
  }
}
