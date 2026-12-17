import { Injectable } from '@nestjs/common';
import { errorMessage, nowSeconds, sleep } from '@/marketplace/common/py';
import { HttpError } from '@/marketplace/http/errors';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { type TaskRecord, TaskRecords } from '@/marketplace/store/task-records';
import { TaskStore } from '@/marketplace/store/task-store';
import type { VerifiedPayment } from '@/marketplace/x402/x402.service';

/**
 * The escrow behind a paid call that settles or refunds it (`/api/debate`,
 * `/api/execute-a2a`). The `task_id` in PAYMENT-SIGNATURE is chosen by the
 * client and escrow ids are public on chain, so the original would settle or
 * refund whichever escrow it named, someone else's included. Before the work
 * runs, the escrow must:
 *
 * - belong to the authenticated caller (`client`), so nobody spends another
 *   wallet's locked funds;
 * - pay the orchestrator (`agent`), so the settlement does not go straight
 *   back to the caller;
 * - still be open (`Created`), hold at least the quoted amount, and have a
 *   deadline far enough away that the caller cannot refund it while the work
 *   runs;
 * - not have paid for another call already: the id is claimed once, for good,
 *   in Postgres.
 */
@Injectable()
export class EscrowPayments {
  constructor(
    private readonly escrow: EscrowClient,
    private readonly orchestrator: Orchestrator,
    private readonly store: TaskStore,
    private readonly records: TaskRecords,
  ) {}

  /** Read-only checks, run before the payment nonce is claimed. Throws `HttpError`. */
  async check(payment: VerifiedPayment, minDeadlineSeconds: number): Promise<void> {
    const taskId = payment.escrowTaskId;
    if (!taskId) return;
    if (!payment.callerWallet) throw new HttpError(401, 'An escrow task_id requires wallet authentication');

    let entry: Record<string, unknown>;
    try {
      entry = await this.escrow.getEscrowStatus(taskId);
    } catch (error) {
      throw new HttpError(502, `Could not read the escrow for this task_id: ${errorMessage(error)}`);
    }
    if (entry.status === 'not_found') throw new HttpError(402, 'No escrow exists on chain for this task_id');
    if (entry.parse_error) throw new HttpError(502, `Could not read the escrow for this task_id: ${String(entry.parse_error)}`);
    if (entry.client !== payment.callerWallet) {
      throw new HttpError(403, 'The escrow for this task_id was funded by a different wallet');
    }
    const orchestrator = this.orchestrator.publicKeyOrNull();
    if (orchestrator && entry.agent !== orchestrator) {
      throw new HttpError(403, 'The escrow for this task_id does not pay the orchestrator');
    }
    if (entry.escrow_status !== 'Created') {
      throw new HttpError(409, `The escrow for this task_id is no longer open (${String(entry.escrow_status)})`);
    }
    const quoted = Number(payment.quotedMinimum);
    if (Number.isFinite(quoted)) {
      const quotedStroops = BigInt(Math.round(quoted * 10_000_000));
      if (BigInt(String(entry.amount_stroops ?? '0')) < quotedStroops) {
        throw new HttpError(402, `The escrow for this task_id holds less than the quoted ${payment.quotedMinimum} USDC`);
      }
    }
    if (Number(entry.deadline ?? 0) < Math.trunc(nowSeconds()) + minDeadlineSeconds) {
      throw new HttpError(
        409,
        `The escrow deadline is too close: it must be at least ${minDeadlineSeconds} seconds away`,
      );
    }
  }

  /**
   * Whether the escrow for `taskId` exists on chain, was funded by `wallet`,
   * is still open and holds at least `minStroops`. A read error counts as
   * "not confirmed". Tries `attempts` times, `intervalMs` apart, for an RPC
   * node that is a ledger behind.
   */
  async depositConfirmed(
    taskId: string,
    wallet: string,
    options: { minStroops?: bigint; attempts?: number; intervalMs?: number } = {},
  ): Promise<boolean> {
    const attempts = options.attempts ?? 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep(options.intervalMs ?? 0);
      let entry: Record<string, unknown>;
      try {
        entry = await this.escrow.getEscrowStatus(taskId);
      } catch {
        continue;
      }
      if (entry.status === 'not_found' || entry.parse_error) continue;
      const funded = BigInt(String(entry.amount_stroops ?? '0')) >= (options.minStroops ?? 1n);
      return entry.client === wallet && entry.escrow_status === 'Created' && funded;
    }
    return false;
  }

  /**
   * A task created from a client deposit (`/api/submit-payment`) runs only
   * once its escrow is confirmed on chain; one recorded as unconfirmed is
   * checked again here and refused with 409 while it still is not.
   */
  async requireVerified(task: TaskRecord, taskId: string, wallet: string): Promise<void> {
    if (task.escrow_verified !== false) return;
    const escrowTaskId = typeof task.escrow_task_id === 'string' && task.escrow_task_id ? task.escrow_task_id : taskId;
    if (!(await this.depositConfirmed(escrowTaskId, wallet))) {
      throw new HttpError(409, 'The escrow for this task is not confirmed on chain yet');
    }
    await this.records.update(taskId, { escrow_verified: true });
    task.escrow_verified = true;
  }

  /** Mark the escrow as used by this call. Throws 409 when another call already used it. */
  async claim(taskId: string): Promise<void> {
    if (!taskId) return;
    if (!(await this.store.claimEscrowTask(taskId))) {
      throw new HttpError(409, 'The escrow for this task_id has already paid for another call');
    }
  }
}
