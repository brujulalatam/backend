import { type CanActivate, createParamDecorator, type ExecutionContext, Injectable } from '@nestjs/common';
import { type ApiRequest, ApiError, bearerToken, setCaller } from '@brujula/http';
import { AccessService, type Person } from '@/access/access.service';

type PersonRequest = ApiRequest & { person?: Person };

const requestOf = (context: ExecutionContext) => context.switchToHttp().getRequest<PersonRequest>();

/** Who the GitHub session of the request belongs to; 401 without a valid one. */
@Injectable()
export class PersonGuard implements CanActivate {
  constructor(private readonly access: AccessService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = requestOf(context);
    const person = await this.access.person(bearerToken(request));
    if (!person) throw new ApiError('github_session_required');
    request.person = person;
    setCaller(request, { kind: 'person', id: String(person.user.id) });
    return true;
  }
}

/** After `PersonGuard`: only approved people. Read on every request, so taking access away acts at once. */
@Injectable()
export class ApprovedPersonGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const status = requestOf(context).person?.status;
    if (status === 'approved') return true;
    throw new ApiError(status === 'blocked' ? 'person_blocked' : 'person_not_approved');
  }
}

/** After `PersonGuard`: only the people of `CODE_REVIEW_ADMIN_IDS`. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly access: AccessService) {}

  canActivate(context: ExecutionContext): boolean {
    const person = requestOf(context).person;
    if (!person || !this.access.isAdmin(person.user.id)) throw new ApiError('admin_required');
    return true;
  }
}

/** The person of the request: `@CurrentPerson() person: Person`. */
export const CurrentPerson = createParamDecorator((_: unknown, context: ExecutionContext) => requestOf(context).person);
