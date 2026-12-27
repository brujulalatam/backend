import { Global, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { AccessService } from '@/access/access.service';
import { AccessStore } from '@/access/access.store';
import { AdminGuard, ApprovedPersonGuard, PersonGuard } from '@/access/person.guard';
import { GrantsStore } from '@/auth/grants.store';
import { SessionsStore } from '@/auth/sessions.store';
import { BotGuard } from '@/bot/bot.guard';
import { StateStore } from '@/bot/state.store';
import { type CodeReviewConfig, loadCodeReviewConfig, missingSettings } from '@/config';
import { GitHubWeb } from '@/github/web-github';
import { StellarRecordReader } from '@/ledger/record-reader';
import { BotJobsController } from '@/modules/bot/bot-jobs.controller';
import { BotJobsService } from '@/modules/bot/bot-jobs.service';
import { BotStateController } from '@/modules/bot/bot-state.controller';
import { BotStateService } from '@/modules/bot/bot-state.service';
import { BotFixesController, BotReportsController } from '@/modules/bot/bot-work.controller';
import { BotWorkService } from '@/modules/bot/bot-work.service';
import { GitHubCallbackController, GitHubSessionsController } from '@/modules/github-sessions/github-sessions.controller';
import { CALLBACK_PATH, GitHubSessionsService } from '@/modules/github-sessions/github-sessions.service';
import { PeopleController } from '@/modules/people/people.controller';
import { PeopleService } from '@/modules/people/people.service';
import { ReportsController } from '@/modules/reports/reports.controller';
import { ReportsService } from '@/modules/reports/reports.service';
import { RepositoriesController } from '@/modules/repositories/repositories.controller';
import { RepositoriesService } from '@/modules/repositories/repositories.service';
import { WebhooksController } from '@/modules/webhooks/webhooks.controller';
import { WebhooksService } from '@/modules/webhooks/webhooks.service';
import { QueueService } from '@/queue/queue.service';
import { SchedulerService } from '@/queue/scheduler.service';
import { AnchorService } from '@/reports/anchor.service';
import { FixesStore } from '@/reports/fixes.store';
import { ReportsStore } from '@/reports/reports.store';
import { CODE_REVIEW_CONFIG, RECORD_READER, WEB_GITHUB } from '@/tokens';
import { DeliveriesStore } from '@/webhooks/deliveries.store';

/**
 * Lyzard's side of the backend: GitHub's deliveries, the queue the bot works from, what the bot reads and
 * writes, and the people, repositories and reports of the dashboard. Needs `DatabaseModule`, `ApiHttpModule`
 * and `NestFactory.create(..., { rawBody: true })`, for the signatures of the deliveries.
 * Global because the marketplace asks its `AccessService` who may run agents.
 */
@Global()
@Module({
  controllers: [
    GitHubSessionsController,
    GitHubCallbackController,
    PeopleController,
    // Before the repositories: their `/:owner/:repo` is shorter.
    ReportsController,
    RepositoriesController,
    BotJobsController,
    BotReportsController,
    BotFixesController,
    BotStateController,
    WebhooksController,
  ],
  providers: [
    { provide: CODE_REVIEW_CONFIG, useFactory: (): CodeReviewConfig => loadCodeReviewConfig() },
    {
      provide: WEB_GITHUB,
      inject: [CODE_REVIEW_CONFIG],
      useFactory: (config: CodeReviewConfig) =>
        config.oauth ? new GitHubWeb(config.oauth.clientId, config.oauth.clientSecret, `${config.publicUrl}${CALLBACK_PATH}`) : null,
    },
    {
      provide: RECORD_READER,
      inject: [CODE_REVIEW_CONFIG],
      useFactory: (config: CodeReviewConfig) => (config.ledger ? new StellarRecordReader(config.ledger.rpcUrl, config.ledger.contractId) : null),
    },
    QueueService,
    SchedulerService,
    DeliveriesStore,
    ReportsStore,
    FixesStore,
    StateStore,
    SessionsStore,
    GrantsStore,
    AccessStore,
    AccessService,
    AnchorService,
    PersonGuard,
    ApprovedPersonGuard,
    AdminGuard,
    BotGuard,
    GitHubSessionsService,
    PeopleService,
    RepositoriesService,
    ReportsService,
    BotJobsService,
    BotWorkService,
    BotStateService,
    WebhooksService,
  ],
  exports: [QueueService, AccessService],
})
export class CodeReviewModule implements OnModuleInit {
  onModuleInit(): void {
    const missing = missingSettings(loadCodeReviewConfig());
    if (missing.length > 0) new Logger('CodeReview').warn(`not configured, what each one covers is off: ${missing.join(', ')}`);
  }
}
