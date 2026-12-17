import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { CodeReviewConfig } from '@/config';
import { type SessionKeys, deriveSessionKeys } from '@/auth/crypto';
import { SessionsStore } from '@/auth/sessions.store';
import { notConfigured, unauthorized } from '@/errors';
import { type ApiRequest, bearerToken } from '@/http';
import { CODE_REVIEW_CONFIG } from '@/tokens';

/** Dashboard routes: `Authorization: Bearer <code review session token>`, else 401 `unauthorized`. */
@Injectable()
export class SessionGuard implements CanActivate {
  private readonly keys: SessionKeys | null;

  constructor(
    @Inject(CODE_REVIEW_CONFIG) config: CodeReviewConfig,
    private readonly sessions: SessionsStore,
  ) {
    this.keys = config.sessionSecret ? deriveSessionKeys(config.sessionSecret) : null;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.keys) throw notConfigured();
    const request = context.switchToHttp().getRequest<ApiRequest>();
    const token = bearerToken(request);
    if (!token || token.length > 200) throw unauthorized();
    const session = await this.sessions.authenticate(token, this.keys);
    if (!session) throw unauthorized();
    request.codeReview = session;
    return true;
  }
}
