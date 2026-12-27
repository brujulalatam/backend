import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { ApiError, type ApiRequest, bearerToken, setCaller } from '@brujula/http';
import { safeEqual } from '@/auth/crypto';
import type { CodeReviewConfig } from '@/config';
import { CODE_REVIEW_CONFIG } from '@/tokens';

/** `Authorization: Bearer ${BOT_API_KEY}`, compared in constant time. */
@Injectable()
export class BotGuard implements CanActivate {
  constructor(@Inject(CODE_REVIEW_CONFIG) private readonly config: CodeReviewConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const key = this.config.botApiKey;
    if (!key) throw new ApiError('not_configured');
    const request = context.switchToHttp().getRequest<ApiRequest>();
    const token = bearerToken(request);
    if (!token || !safeEqual(token, key)) throw new ApiError('bot_key_invalid');
    setCaller(request, { kind: 'bot', id: 'lyzard' });
    return true;
  }
}
