import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { errorMessage } from '@/marketplace/common/py';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { StellarChain } from '@/marketplace/stellar/chain';
import { sweepExpiredRefunds } from '@/marketplace/refunds/refund-sweeper';
import { TaskStore } from '@/marketplace/store/task-store';

/**
 * Background jobs of the original lifespan: the refund sweeper loop and the
 * RPC warm-up.
 *
 * Every 60 seconds: refund expired escrows (only when the orchestrator key is
 * configured), then delete old tasks (24 h; financially open ones are kept)
 * and expired nonces (5 min). The first cycle runs 60 seconds after boot.
 * Errors are logged and never stop the loop.
 */
export const SWEEP_INTERVAL_MS = 60_000;

@Injectable()
export class RefundSweeperScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('sweeper');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly store: TaskStore,
    private readonly escrow: EscrowClient,
    private readonly orchestrator: Orchestrator,
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.runCycle(), SWEEP_INTERVAL_MS);
    this.timer.unref?.();
    // Not awaited: the server accepts connections while the warm-up runs.
    void this.warmRpcConnection();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Pay the first-connection cost at boot instead of on a user's first request. Failures are ignored. */
  async warmRpcConnection(): Promise<void> {
    const logger = new Logger('warmup');
    const started = Date.now();
    try {
      await this.chain.rpc().getHealth();
      logger.log(`RPC connection warmed in ${((Date.now() - started) / 1000).toFixed(2)}s (${this.settings.stellar.rpcUrl})`);
    } catch (error) {
      logger.warn(`RPC warm-up skipped: ${errorMessage(error)}`);
    }
  }

  /** One cycle of the loop; overlapping cycles are skipped. */
  async runCycle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const orchestrator = this.orchestrator.keypair();
      if (orchestrator) {
        const result = await sweepExpiredRefunds(this.store, orchestrator, {
          refundFn: (_kp, taskId) => this.escrow.refundEscrow(orchestrator, taskId),
          statusFn: (taskId) => this.escrow.getEscrowStatus(taskId),
          maxPerSweep: this.settings.refundSweeperMaxPerCycle,
          retryIntervalSeconds: this.settings.refundSweeperRetryIntervalSeconds,
        });
        if (result.refunded || result.unreadable || result.refused || result.failed || result.skipped) {
          this.logger.log(
            `Sweeper: refunded=${result.refunded} unreadable=${result.unreadable} refused=${result.refused} ` +
              `failed=${result.failed} dead_letter=${result.dead_letter} skipped=${result.skipped}`,
          );
        }
      }
      const cleaned = await this.store.cleanup(86400);
      if (cleaned.deleted) this.logger.log(`Sweeper: cleaned ${cleaned.deleted} old tasks`);
      if (cleaned.preserved_open) {
        this.logger.warn(`Sweeper: ${cleaned.preserved_open} old task(s) kept — escrow may still hold funds`);
      }
      await this.store.cleanupNonces(300);
    } catch (error) {
      this.logger.error(`Sweeper: unexpected error: ${errorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }
}
