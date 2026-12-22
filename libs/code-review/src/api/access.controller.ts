import { Body, Controller, Get, HttpCode, Logger, Param, Post, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminGuard } from '@/access/access.guard';
import { AccessStore } from '@/access/access.store';
import { SessionGuard } from '@/auth/session.guard';
import { ApiError, notFound, unauthorized } from '@/errors';
import type { ApiRequest } from '@/http';
import { QueueService } from '@/queue/queue.service';
import type { AccessPerson, AccessView, WebUser } from '@/types';
import { parse } from '@/validation';

const USER_ID = /^[1-9]\d{0,14}$/;
const DecisionSchema = z.object({ status: z.enum(['approved', 'blocked']) });

/** Who is signed in and whether they may use Lyzard, and the admins' waitlist. */
@Controller('v1/code-review')
@UseGuards(SessionGuard)
export class AccessController {
  private readonly logger = new Logger('CodeReviewAccess');

  constructor(
    private readonly access: AccessStore,
    private readonly queue: QueueService,
  ) {}

  /** Open to people on the waitlist: it is how the dashboard tells them they are on it. */
  @Get('me')
  async me(@Req() request: ApiRequest): Promise<{ user: WebUser; access: AccessView }> {
    if (!request.codeReview) throw unauthorized();
    const { user } = request.codeReview;
    const admin = this.access.isAdmin(user.id);
    const [status, pending] = await Promise.all([this.access.status(user.id), admin ? this.access.pendingCount() : 0]);
    return { user, access: { status, admin, pending } };
  }

  @Get('access')
  @UseGuards(AdminGuard)
  async list(): Promise<{ people: AccessPerson[] }> {
    return { people: await this.access.people() };
  }

  @Post('access/:userId')
  @HttpCode(200)
  @UseGuards(AdminGuard)
  async decide(@Req() request: ApiRequest, @Param('userId') userId: string, @Body() body: unknown): Promise<{ status: 'approved' | 'blocked' }> {
    if (!USER_ID.test(userId)) throw notFound();
    const { status } = parse(DecisionSchema, body);
    const id = Number(userId);
    if (this.access.isAdmin(id)) throw new ApiError(409, 'is-admin');
    const by = request.codeReview!.user.login;
    if (!(await this.access.decide(id, status, by))) throw notFound();
    this.logger.log(`access of GitHub user ${id} set to ${status} by ${by}`);
    // Their installations were ignored until now: this sets up what installing would have (the review label).
    if (status === 'approved') {
      await this.queue.enqueue({ type: 'sweep.labels', serialKey: 'sweep:labels', coalesce: 'sweep', maxAttempts: 2, payload: {} });
    }
    return { status };
  }
}
