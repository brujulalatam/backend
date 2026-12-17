import { Injectable } from '@nestjs/common';
import { Keypair } from '@stellar/stellar-sdk';

/**
 * The orchestrator hot key (`ORCHESTRATOR_SECRET_KEY`), read at call time as
 * `_load_orchestrator_kp` did. Null when unset; a malformed secret throws.
 */
@Injectable()
export class Orchestrator {
  keypair(): Keypair | null {
    const secret = process.env.ORCHESTRATOR_SECRET_KEY;
    if (!secret) return null;
    return Keypair.fromSecret(secret);
  }

  /** The public key, or null when unset or malformed (used by the health snapshot). */
  publicKeyOrNull(): string | null {
    try {
      return this.keypair()?.publicKey() ?? null;
    } catch {
      return null;
    }
  }
}
