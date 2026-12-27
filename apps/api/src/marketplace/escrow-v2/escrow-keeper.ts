import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { Keypair } from '@stellar/stellar-sdk';
import { errorMessage, nowSeconds } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { ContractCallError, type ContractKind, ContractsV2, type SentCall } from '@/marketplace/stellar/v2/contracts-v2';
import { type EscrowState, EscrowV2Store } from '@/marketplace/store/escrow-v2-store';

/**
 * The keeper: a plain Stellar account (`KEEPER_SECRET_KEY`) that pays the fees of the calls any account may make
 * once a time-out has passed. No contract gives it a role, so it can only do what any stranger could:
 *
 * - `refund_expired` when an escrow is still waiting for a delivery after its deadline (money back to the client);
 * - `release_after_review` when the client neither approved nor rejected within the review window (money to the
 *   agents' payout accounts);
 * - `split_after_arbitration_timeout` when an arbiter never ruled on a dispute;
 * - `claim` for money a closed escrow could not send (the recipient's account refused the transfer);
 * - `extend_ttl` on open escrows, every agent and both contracts, so their state does not expire.
 *
 * Every call is simulated first; one that would fail (the state moved meanwhile) is skipped.
 */
export const ARBITRATION_TIMEOUT_SECONDS = 30 * 24 * 60 * 60;

export interface KeeperCycle {
  refunded: number;
  released: number;
  split: number;
  claimed: number;
  skipped: number;
  failed: number;
}

@Injectable()
export class EscrowKeeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('escrow-v2-keeper');
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastTtlRun = 0;
  private warnedNoKey = false;

  constructor(
    private readonly contracts: ContractsV2,
    private readonly store: EscrowV2Store,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  /** The keeper key, or null when unset. It must not be a key with any role in Brújula's contracts. */
  keypair(): Keypair | null {
    const secret = process.env.KEEPER_SECRET_KEY;
    return secret ? Keypair.fromSecret(secret) : null;
  }

  onApplicationBootstrap(): void {
    if (!this.contracts.configured()) return;
    this.timer = setInterval(() => void this.runCycle(), this.settings.escrowV2.keeperIntervalSeconds * 1000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runCycle(now = Math.trunc(nowSeconds())): Promise<KeeperCycle | null> {
    if (this.running) return null;
    const keeper = this.keypair();
    if (!keeper) {
      if (!this.warnedNoKey) this.logger.warn('KEEPER_SECRET_KEY not set: expired escrows wait for anyone else to close them');
      this.warnedNoKey = true;
      return null;
    }
    this.running = true;
    const cycle: KeeperCycle = { refunded: 0, released: 0, split: 0, claimed: 0, skipped: 0, failed: 0 };
    await this.work(keeper, now, cycle)
      .catch((error: unknown) => this.logger.error(`keeper: unexpected error: ${errorMessage(error)}`))
      .finally(() => (this.running = false));
    return cycle;
  }

  private async work(keeper: Keypair, now: number, cycle: KeeperCycle): Promise<void> {
    const max = this.settings.escrowV2.keeperMaxPerCycle;
    for (const state of await this.store.dueForKeeper(now, ARBITRATION_TIMEOUT_SECONDS, max)) {
      await this.close(keeper, state, cycle);
    }
    for (const state of await this.store.withDebts(max)) {
      for (const recipient of Object.keys(state.owed)) {
        const sent = await this.call(keeper, 'claim', { task_id: state.task_id, recipient }, cycle);
        if (sent?.status === 'SUCCESS') cycle.claimed++;
      }
    }
    if (now - this.lastTtlRun >= this.settings.escrowV2.ttlIntervalSeconds) {
      await this.extendTtls(keeper);
      this.lastTtlRun = now;
    }
    if (cycle.refunded || cycle.released || cycle.split || cycle.claimed || cycle.failed) {
      this.logger.log(
        `keeper: refunded=${cycle.refunded} released=${cycle.released} split=${cycle.split} ` +
          `claimed=${cycle.claimed} skipped=${cycle.skipped} failed=${cycle.failed}`,
      );
    }
  }

  private async close(keeper: Keypair, state: EscrowState, cycle: KeeperCycle): Promise<void> {
    const args = { task_id: state.task_id };
    if (state.status === 'Funded') {
      if ((await this.call(keeper, 'refund_expired', args, cycle))?.status === 'SUCCESS') cycle.refunded++;
    } else if (state.status === 'Submitted') {
      if ((await this.call(keeper, 'release_after_review', args, cycle))?.status === 'SUCCESS') cycle.released++;
    } else if (state.status === 'Disputed') {
      if ((await this.call(keeper, 'split_after_arbitration_timeout', args, cycle))?.status === 'SUCCESS') cycle.split++;
    }
  }

  private async call(
    keeper: Keypair,
    fn: string,
    args: Record<string, unknown>,
    cycle: KeeperCycle,
  ): Promise<SentCall | null> {
    const failed = (reason: string): null => {
      cycle.failed++;
      this.logger.warn(`keeper: ${fn}(${JSON.stringify(args)}) ${reason}`);
      return null;
    };
    const sent = await this.contracts.invoke('escrow', fn, args, keeper).catch((error: unknown) => {
      if (!(error instanceof ContractCallError)) return failed(`failed: ${errorMessage(error)}`);
      // A simulation that fails means the escrow moved (or the clock of the RPC node is behind): try next cycle.
      cycle.skipped++;
      return null;
    });
    if (sent && sent.status !== 'SUCCESS') failed(`${sent.status}: ${sent.error ?? ''} tx=${sent.hash}`);
    return sent;
  }

  /** Extend the TTL of open escrows, of every registered agent and, through them, of both contracts. */
  async extendTtls(keeper: Keypair): Promise<number> {
    let extended = 0;
    for (const { task_id } of await this.store.openStates(500)) {
      if (await this.extend(keeper, 'escrow', { task_id })) extended++;
    }
    for (const handle of await this.registeredHandles()) {
      if (await this.extend(keeper, 'registry', { handle })) extended++;
    }
    return extended;
  }

  private async extend(keeper: Keypair, contract: ContractKind, args: Record<string, unknown>): Promise<boolean> {
    const sent = await this.contracts.invoke(contract, 'extend_ttl', args, keeper).catch((error: unknown) => {
      this.logger.warn(`keeper: ${contract} extend_ttl(${JSON.stringify(args)}) failed: ${errorMessage(error)}`);
      return null;
    });
    return sent?.status === 'SUCCESS';
  }

  /** The agents of the registry, or the ones read before it stopped answering. */
  private async registeredHandles(): Promise<string[]> {
    const handles: string[] = [];
    const readAll = async () => {
      const count = Number(await this.contracts.read('registry', 'count'));
      for (let start = 0; start < count; start += 50) {
        const agents = await this.contracts.read<{ handle: string }[]>('registry', 'list', { start, limit: 50 });
        handles.push(...(agents ?? []).map(({ handle }) => handle));
      }
    };
    await readAll().catch((error: unknown) => this.logger.warn(`keeper: could not list agents for TTL extension: ${errorMessage(error)}`));
    return handles;
  }
}
