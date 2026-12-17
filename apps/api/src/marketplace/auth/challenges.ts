import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Sign-in challenges the server can recognise as its own, without storing
 * them: `issued_at (4 bytes) || random || HMAC(key, public key, issued_at,
 * random)` in base64url. A challenge is accepted only when its MAC checks out
 * for the claimed public key (or for no key, when it was issued without one)
 * and it is less than `CHALLENGE_TTL_SECONDS` old.
 *
 * The original accepted any string as a challenge as long as it had not been
 * seen in the last five minutes, so a signature over any text (one made for
 * another site, or a captured X-Wallet-Auth header once its nonce had been
 * pruned) signed the caller in.
 *
 * Sizes keep the wire format: `/api/auth/challenge` hands out 32 characters,
 * as the uuid hex it replaces, and `/api/auth/challenge-tx` 28, the memo text
 * limit of the challenge transaction.
 */
export const CHALLENGE_TTL_SECONDS = 300;
/** Tolerated clock skew for a challenge that looks issued in the future (several API instances). */
const FUTURE_SKEW_SECONDS = 30;
const MAC_BYTES = 12;
/** Total bytes → random bytes, for the two challenge lengths (32 and 28 base64url characters). */
const LAYOUTS: Record<number, number> = { 24: 8, 21: 5 };

export type ChallengeSize = 'message' | 'memo';

export class AuthChallenges {
  constructor(private readonly key: Buffer) {}

  private mac(publicKey: string, head: Buffer): Buffer {
    return createHmac('sha256', this.key)
      .update('brujula-wallet-auth-challenge\n')
      .update(publicKey)
      .update('\n')
      .update(head)
      .digest()
      .subarray(0, MAC_BYTES);
  }

  /** A new challenge, bound to `publicKey` when one is given ("" binds it to no key). */
  issue(publicKey: string, size: ChallengeSize, now = Math.floor(Date.now() / 1000)): string {
    const total = size === 'memo' ? 21 : 24;
    const head = Buffer.alloc(4 + LAYOUTS[total]!);
    head.writeUInt32BE(now >>> 0, 0);
    randomBytes(LAYOUTS[total]!).copy(head, 4);
    return Buffer.concat([head, this.mac(publicKey, head)]).toString('base64url');
  }

  /** True when this server issued `challenge` for `publicKey` (or for no key) and it has not expired. */
  verify(challenge: string, publicKey: string, now = Math.floor(Date.now() / 1000)): boolean {
    if (!/^[A-Za-z0-9_-]+$/.test(challenge)) return false;
    const raw = Buffer.from(challenge, 'base64url');
    const randomLength = LAYOUTS[raw.length];
    if (randomLength === undefined || raw.toString('base64url') !== challenge) return false;
    const head = raw.subarray(0, 4 + randomLength);
    const mac = raw.subarray(4 + randomLength);
    const issuedAt = head.readUInt32BE(0);
    if (issuedAt > now + FUTURE_SKEW_SECONDS || now - issuedAt > CHALLENGE_TTL_SECONDS) return false;
    return [publicKey, ''].some((key) => timingSafeEqual(this.mac(key, head), mac));
  }
}
