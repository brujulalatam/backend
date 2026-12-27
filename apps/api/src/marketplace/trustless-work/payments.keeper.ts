import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { AccessService } from '@brujula/code-review';
import { errorMessage, nowSeconds } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { PaymentFlow } from '@/marketplace/trustless-work/payment-flow';
import { PaymentsStore } from '@/marketplace/trustless-work/payments.store';

/** A contract nobody funded within a day is not read again until its client comes back to it. */
const UNFUNDED_SECONDS = 86_400;

/**
 * Moves payments on when nobody is looking: returns the money when the agent failed or its time ran out,
 * finishes a delivery or a refund that was cut short, and starts the agent when the client paid and left.
 */
@Injectable()
export class PaymentsKeeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('payments-keeper');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly payments: PaymentFlow,
    private readonly store: PaymentsStore,
    private readonly access: AccessService,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.payments.enabled()) {
      this.logger.warn('Trustless Work payments are off: TRUSTLESS_WORK_API_KEY, _PLATFORM_ADDRESS and _RESOLVER_SECRET_KEY are needed, and _WASM_HASHES on the public network');
      return;
    }
    this.timer = setInterval(() => void this.runCycle(), this.settings.trustlessWork.keeperIntervalSeconds * 1000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** What happened to each payment that moved, by id. Null when a cycle is already running. */
  async runCycle(now = Math.trunc(nowSeconds())): Promise<Record<string, string> | null> {
    if (this.running) return null;
    this.running = true;
    const outcomes: Record<string, string> = {};
    await this.advanceDue(now, outcomes).catch((error: unknown) => this.logger.error(`Unexpected error: ${errorMessage(error)}`));
    this.running = false;
    return outcomes;
  }

  private async advanceDue(now: number, outcomes: Record<string, string>): Promise<void> {
    const { keeperMaxPerCycle, releaseAfterReview } = this.settings.trustlessWork;
    for (const payment of await this.store.dueForKeeper(now - UNFUNDED_SECONDS, keeperMaxPerCycle, releaseAfterReview)) {
      const moved = this.payments.advance(payment, (wallet) => this.access.walletApproved(wallet));
      const outcome = await moved.catch(async (error: unknown) => {
        this.logger.warn(`${payment.id}: ${errorMessage(error)}`);
        // Behind the others, or one that always fails would keep them waiting.
        await this.store.update(payment.id, { checked_at: now });
        return null;
      });
      if (!outcome) continue;
      outcomes[payment.id] = outcome;
      this.logger.log(`${payment.id}: ${outcome}`);
    }
  }
}
