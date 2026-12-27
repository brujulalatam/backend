import { Inject, Injectable } from '@nestjs/common';
import { inTransaction, PG_POOL } from '@brujula/database';
import type { Pool, PoolClient } from 'pg';
import { AccessStore } from '@/access/access.store';
import { QueueService } from '@/queue/queue.service';
import { type Delivery, deliveryAction, deliveryInstallation, deliveryRepository, eventJob, isHandled } from '@/webhooks/events';

export type DeliveryOutcome = { status: 'duplicate' } | { status: 'ignored' } | { status: 'not-approved' } | { status: 'queued'; jobId: string };

/**
 * Records each GitHub delivery once and queues the ones Lyzard handles, in one transaction. Deliveries of
 * an installation nobody approved are recorded and go no further: the bot never sees them.
 */
@Injectable()
export class DeliveriesStore {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly queue: QueueService,
    private readonly access: AccessStore,
  ) {}

  async receive(delivery: Delivery): Promise<DeliveryOutcome> {
    const outcome = await inTransaction(this.pool, (client) => this.handle(delivery, client));
    // Wake long polls only once the job is committed and visible.
    if (outcome.status === 'queued') this.queue.events.emit('job');
    return outcome;
  }

  private async handle(delivery: Delivery, client: PoolClient): Promise<DeliveryOutcome> {
    const action = deliveryAction(delivery.payload);
    const installation = deliveryInstallation(delivery.payload);
    const inserted = await client.query(
      `INSERT INTO code_review_deliveries (delivery_id, event, action, installation_id, repository)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (delivery_id) DO NOTHING`,
      [delivery.id, delivery.event, action, installation, deliveryRepository(delivery.payload)],
    );
    if (!inserted.rowCount) return { status: 'duplicate' };
    await this.access.trackInstallation(delivery, client);
    if (!isHandled(delivery.event, action)) return { status: 'ignored' };
    if (!(await this.access.installationEnabled(installation, client))) return { status: 'not-approved' };
    const job = await this.queue.enqueue(eventJob(delivery), client);
    await client.query('UPDATE code_review_deliveries SET job_id = $2 WHERE delivery_id = $1', [delivery.id, job.id]);
    return { status: 'queued', jobId: job.id };
  }

  async prune(): Promise<void> {
    await this.pool.query(`DELETE FROM code_review_deliveries WHERE received_at < now() - interval '30 days'`);
  }
}
