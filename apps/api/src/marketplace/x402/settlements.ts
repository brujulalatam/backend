import { Injectable, Logger } from '@nestjs/common';
import { errorMessage, fixed7 } from '@/marketplace/common/py';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';

/** Money that left an escrow for whoever did the work. */
export interface Settlement {
  tx: string;
  cost_usdc: string;
}

/** Money that went back to the client. */
export interface Refund {
  tx: string | null;
  status: string;
}

/**
 * Closing the escrows of the previous contract with the orchestrator's key. It only happens while
 * `LEGACY_ORCHESTRATOR_SETTLEMENT` is on; otherwise everything here answers null and the client gets the money back
 * once the deadline passes.
 */
@Injectable()
export class Settlements {
  private readonly logger = new Logger('settlements');

  constructor(
    private readonly escrow: EscrowClient,
    private readonly orchestrator: Orchestrator,
  ) {}

  get enabled(): boolean {
    return this.orchestrator.settlementKeypair() !== null;
  }

  /** Pays `stroops` of the escrow to its agent and the rest back to the client. Null when it did not happen. */
  settle(taskId: string, stroops: number): Promise<Settlement | null> {
    const key = this.orchestrator.settlementKeypair();
    if (!key || !taskId || stroops <= 0) return Promise.resolve(null);
    return this.confirmed(taskId, stroops, this.escrow.settleEscrow(key, taskId, stroops));
  }

  /** Pays each agent of a team its part and the rest back to the client. */
  settleTeam(taskId: string, splits: [string, number][]): Promise<Settlement | null> {
    const key = this.orchestrator.settlementKeypair();
    if (!key || !splits.length) return Promise.resolve(null);
    const total = splits.reduce((sum, [, stroops]) => sum + stroops, 0);
    return this.confirmed(taskId, total, this.escrow.settleTeamEscrow(key, taskId, splits));
  }

  /** Gives everything back. When it fails, the refund sweeper tries again after the deadline. */
  async refund(taskId: string): Promise<Refund | null> {
    const key = this.orchestrator.settlementKeypair();
    if (!key || !taskId) return null;
    const sent = await this.escrow.refundEscrow(key, taskId).catch((error: unknown) => {
      this.logger.error(`Could not refund ${taskId}: ${errorMessage(error)}`);
      return { hash: null, status: 'ERROR' };
    });
    return { tx: sent.hash, status: sent.status };
  }

  private async confirmed(taskId: string, stroops: number, sending: ReturnType<EscrowClient['settleEscrow']>): Promise<Settlement | null> {
    const sent = await sending.catch((error: unknown) => ({ hash: null, status: 'ERROR', error: errorMessage(error) }));
    if (sent.hash && sent.status === 'SUCCESS') return { tx: sent.hash, cost_usdc: fixed7(stroops / 10_000_000) };
    this.logger.error(`Could not settle ${taskId}: ${sent.status} ${sent.error ?? ''}`);
    return null;
  }
}
