import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { CodeReviewConfig } from '@/config';
import { safeEqual } from '@/auth/crypto';
import { notConfigured, unauthorized } from '@/errors';
import { type ApiRequest, bearerToken } from '@/http';
import { CODE_REVIEW_CONFIG } from '@/tokens';

/** `/v1/bot/*`: `Authorization: Bearer ${BOT_API_KEY}`, compared in constant time. */
@Injectable()
export class BotAuthGuard implements CanActivate {
  constructor(@Inject(CODE_REVIEW_CONFIG) private readonly config: CodeReviewConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const key = this.config.botApiKey;
    if (!key) throw notConfigured();
    const token = bearerToken(context.switchToHttp().getRequest<ApiRequest>());
    if (!token || !safeEqual(token, key)) throw unauthorized();
    return true;
  }
}
