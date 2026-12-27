import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import { AccessStore } from '@/access/access.store';
import { deriveSessionKeys } from '@/auth/crypto';
import { GrantsStore, type UserToken } from '@/auth/grants.store';
import { StateStore } from '@/bot/state.store';
import type { CodeReviewConfig } from '@/config';
import type { WebGitHub } from '@/github/web-github';
import type { BotStatus } from '@/modules/bot/bot-state.interfaces';
import { QueueService } from '@/queue/queue.service';
import { CODE_REVIEW_CONFIG, WEB_GITHUB } from '@/tokens';

@Injectable()
export class BotStateService {
  constructor(
    @Inject(CODE_REVIEW_CONFIG) private readonly config: CodeReviewConfig,
    @Inject(WEB_GITHUB) private readonly github: WebGitHub | null,
    private readonly grants: GrantsStore,
    private readonly access: AccessStore,
    private readonly queue: QueueService,
    private readonly state: StateStore,
  ) {}

  async installations(): Promise<{ enabled: number[] }> {
    return { enabled: await this.access.enabledInstallations() };
  }

  async userToken(userId: number): Promise<UserToken> {
    const { sessionSecret } = this.config;
    if (!this.github || !sessionSecret) throw new ApiError('not_configured');
    const granted = await this.grants.token(userId, this.github, deriveSessionKeys(sessionSecret));
    if (!granted) throw new ApiError('user_token_not_found');
    return granted;
  }

  async saveRouting(scope: string, stats: unknown, revision: number): Promise<{ revision: number }> {
    if (!(await this.state.putRouting(scope, stats, revision))) throw new ApiError('revision_mismatch');
    return { revision: revision + 1 };
  }

  async status(): Promise<BotStatus> {
    const [jobs, workers] = await Promise.all([this.queue.stats(), this.state.workers()]);
    return { jobs, workers };
  }
}
