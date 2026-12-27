import { Injectable, Logger } from '@nestjs/common';
import { ApiError, type Page, pageOf } from '@brujula/http';
import type { Person } from '@/access/access.service';
import { AccessStore, type PeopleFilter } from '@/access/access.store';
import type { Decision, Me } from '@/modules/people/people.interfaces';
import { QueueService } from '@/queue/queue.service';
import type { AccessPerson } from '@/types';

@Injectable()
export class PeopleService {
  private readonly logger = new Logger('People');

  constructor(
    private readonly access: AccessStore,
    private readonly queue: QueueService,
  ) {}

  async me({ user, status }: Person): Promise<Me> {
    const admin = this.access.isAdmin(user.id);
    return { user, access: { status, admin, pending: admin ? await this.access.pendingCount() : 0 } };
  }

  async list(filter: PeopleFilter): Promise<Page<AccessPerson>> {
    const { items, total } = await this.access.people(filter);
    return pageOf(items, total, filter);
  }

  async get(id: number): Promise<AccessPerson> {
    const person = await this.access.find(id);
    if (!person) throw new ApiError('not_found');
    return person;
  }

  async decide(id: number, decision: Decision, by: string): Promise<AccessPerson> {
    if (this.access.isAdmin(id)) throw new ApiError('person_is_admin');
    if (!(await this.access.decide(id, decision, by))) throw new ApiError('not_found');
    this.logger.log(`access of GitHub user ${id} set to ${decision} by ${by}`);
    // Their installations were ignored until now: this sets up what installing would have (the review label).
    if (decision === 'approved') {
      await this.queue.enqueue({ type: 'sweep.labels', serialKey: 'sweep:labels', coalesce: 'sweep', maxAttempts: 2, payload: {} });
    }
    return this.get(id);
  }
}
