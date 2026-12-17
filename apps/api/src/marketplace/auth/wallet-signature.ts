import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { pyB64decodeStrict, pyFromHex } from '@/marketplace/common/py';

/**
 * Wallet sign-in by SEP-53 message signature.
 *
 * The payload a wallet signs is `sha256("Stellar Signed Message:\n" + message)`.
 * The prefix keeps a login challenge from being replayable as a signature over
 * a transaction hash or an auth entry.
 *
 * What a valid signature proves (SEP-53, Security Concerns): control of the
 * private key, NOT control of the Stellar account. On a multisig account a
 * signer below the threshold still verifies.
 */
export const SEP53_PREFIX = Buffer.from('Stellar Signed Message:\n', 'utf8');

export function sep53Digest(message: string | Buffer): Buffer {
  const bytes = typeof message === 'string' ? Buffer.from(message, 'utf8') : message;
  return createHash('sha256').update(Buffer.concat([SEP53_PREFIX, bytes])).digest();
}

/** Wallets return hex or base64; accept both when they decode to 64 bytes. */
function decodeSignature(signature: string): Buffer | null {
  const hex = pyFromHex(signature);
  if (hex && hex.length === 64) return hex;
  try {
    const raw = pyB64decodeStrict(signature);
    if (raw.length === 64) return raw;
  } catch {
    // neither encoding
  }
  return null;
}

/** Verify a SEP-53 signature over `challenge`. Never throws. */
export function verifyWalletSignature(publicKey: string, challenge: string, signature: string): boolean {
  if (!challenge || !signature || !publicKey) return false;
  const signatureBytes = decodeSignature(signature);
  if (!signatureBytes) return false;
  try {
    return Keypair.fromPublicKey(publicKey).verify(sep53Digest(challenge), signatureBytes);
  } catch {
    return false;
  }
}
