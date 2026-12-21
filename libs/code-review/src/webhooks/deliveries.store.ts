import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool } from 'pg';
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
    const action = deliveryAction(delivery.payload);
    const client = await this.pool.connect();
    let outcome: DeliveryOutcome;
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO code_review_deliveries (delivery_id, event, action, installation_id, repository)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (delivery_id) DO NOTHING`,
        [delivery.id, delivery.event, action, deliveryInstallation(delivery.payload), deliveryRepository(delivery.payload)],
      );
      const duplicate = (inserted.rowCount ?? 0) === 0;
      if (!duplicate) await this.access.trackInstallation(delivery, client);
      if (duplicate) {
        outcome = { status: 'duplicate' };
      } else if (!isHandled(delivery.event, action)) {
        outcome = { status: 'ignored' };
      } else if (!(await this.access.installationEnabled(deliveryInstallation(delivery.payload), client))) {
        outcome = { status: 'not-approved' };
      } else {
        const job = await this.queue.enqueue(eventJob(delivery), client);
        await client.query('UPDATE code_review_deliveries SET job_id = $2 WHERE delivery_id = $1', [delivery.id, job.id]);
        outcome = { status: 'queued', jobId: job.id };
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    // Wake long polls only once the job is committed and visible.
    if (outcome.status === 'queued') this.queue.events.emit('job');
    return outcome;
  }

  async prune(): Promise<void> {
    await this.pool.query(`DELETE FROM code_review_deliveries WHERE received_at < now() - interval '30 days'`);
  }
}
