import { Global, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { AccessGuard, AdminGuard } from '@/access/access.guard';
import { AccessService } from '@/access/access.service';
import { AccessStore } from '@/access/access.store';
import { AccessController } from '@/api/access.controller';
import { AnchorService } from '@/api/anchor.service';
import { CodeReviewAuthController, CALLBACK_PATH } from '@/api/auth.controller';
import { CodeReviewController } from '@/api/code-review.controller';
import { RepositoriesService } from '@/api/repositories.service';
import { GrantsStore } from '@/auth/grants.store';
import { SessionGuard } from '@/auth/session.guard';
import { SessionsStore } from '@/auth/sessions.store';
import { BotAuthGuard } from '@/bot/bot-auth.guard';
import { BotController } from '@/bot/bot.controller';
import { StateStore } from '@/bot/state.store';
import { type CodeReviewConfig, loadCodeReviewConfig, missingSettings } from '@/config';
import { GitHubWeb } from '@/github/web-github';
import { StellarRecordReader } from '@/ledger/record-reader';
import { QueueService } from '@/queue/queue.service';
import { SchedulerService } from '@/queue/scheduler.service';
import { FixesStore } from '@/reports/fixes.store';
import { ReportsStore } from '@/reports/reports.store';
import { CODE_REVIEW_CONFIG, RECORD_READER, WEB_GITHUB } from '@/tokens';
import { DeliveriesStore } from '@/webhooks/deliveries.store';
import { GitHubWebhooksController } from '@/webhooks/webhooks.controller';

/**
 * Lyzard's side of the backend: GitHub webhooks, the job queue the bot works from, the bot's data API
 * (`/v1/bot`) and the code review API the dashboard uses (`/v1/code-review`). Needs `DatabaseModule`
 * (global) and `NestFactory.create(..., { rawBody: true })` for webhook signatures.
 * Global because the marketplace asks its `AccessService` who may run agents.
 */
@Global()
@Module({
  controllers: [GitHubWebhooksController, BotController, CodeReviewAuthController, AccessController, CodeReviewController],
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
    DeliveriesStore,
    ReportsStore,
    FixesStore,
    StateStore,
    SessionsStore,
    GrantsStore,
    SessionGuard,
    AccessStore,
    AccessService,
    AccessGuard,
    AdminGuard,
    BotAuthGuard,
    AnchorService,
    RepositoriesService,
    SchedulerService,
  ],
  exports: [QueueService, AccessService],
})
export class CodeReviewModule implements OnModuleInit {
  onModuleInit(): void {
    const missing = missingSettings(loadCodeReviewConfig());
    if (missing.length > 0) new Logger('CodeReview').warn(`not configured, what each one covers is off: ${missing.join(', ')}`);
  }
}
