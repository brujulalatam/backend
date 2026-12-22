import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { AccessStore } from '@/access/access.store';
import { ApiError, unauthorized } from '@/errors';
import type { ApiRequest } from '@/http';

/** After `SessionGuard`: only approved people, else 403 `not-approved`. Read on every request, so a block acts at once. */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private readonly access: AccessStore) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const session = context.switchToHttp().getRequest<ApiRequest>().codeReview;
    if (!session) throw unauthorized();
    if ((await this.access.status(session.user.id)) !== 'approved') throw new ApiError(403, 'not-approved');
    return true;
  }
}

/** After `SessionGuard`: only `CODE_REVIEW_ADMIN_IDS`, else 403 `forbidden`. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly access: AccessStore) {}

  canActivate(context: ExecutionContext): boolean {
    const session = context.switchToHttp().getRequest<ApiRequest>().codeReview;
    if (!session) throw unauthorized();
    if (!this.access.isAdmin(session.user.id)) throw new ApiError(403, 'forbidden');
    return true;
  }
}
