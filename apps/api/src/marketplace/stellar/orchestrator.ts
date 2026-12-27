import { attempt } from '@brujula/http';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Keypair } from '@stellar/stellar-sdk';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';

/**
 * The orchestrator hot key (`ORCHESTRATOR_SECRET_KEY`), read at call time as
 * `_load_orchestrator_kp` did. Null when unset; a malformed secret throws.
 */
@Injectable()
export class Orchestrator {
  constructor(@Optional() @Inject(MARKETPLACE_SETTINGS) private readonly settings?: MarketplaceSettings) {}

  /**
   * The key for settling, refunding and attesting v1 escrows, or null. The v2 design takes that power away from
   * Brújula (clients approve, time-outs are permissionless), so the legacy flow is off unless
   * LEGACY_ORCHESTRATOR_SETTLEMENT=true; the code stays for the escrows still open on the v1 contract.
   */
  settlementKeypair(): Keypair | null {
    if (!this.settings?.escrowV2.legacyOrchestratorSettlement) return null;
    return this.keypair();
  }

  keypair(): Keypair | null {
    const secret = process.env.ORCHESTRATOR_SECRET_KEY;
    if (!secret) return null;
    return Keypair.fromSecret(secret);
  }

  /** The public key, or null when unset or malformed (used by the health snapshot). */
  publicKeyOrNull(): string | null {
    return attempt(() => this.keypair()?.publicKey()) ?? null;
  }
}
