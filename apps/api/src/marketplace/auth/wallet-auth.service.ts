import { Inject, Injectable } from '@nestjs/common';
import { FeeBumpTransaction, Keypair, type Memo, type Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import type { Request } from 'express';
import { pyB64decode } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { HttpError } from '@/marketplace/http/errors';
import { SESSION_TOKENS, SessionTokenError, type SessionTokens } from '@/marketplace/auth/session-tokens';
import { verifyWalletSignature } from '@/marketplace/auth/wallet-signature';
import { AuthChallenges } from '@/marketplace/auth/challenges';
import { SignInMessages } from '@/marketplace/auth/sign-in-message';
import { TaskStore } from '@/marketplace/store/task-store';

/**
 * Wallet authentication: session JWTs, the legacy `X-Wallet-Auth` header and
 * the signed-challenge validation both of them rest on. Port of
 * `_validate_signed_challenge` and `_wallet_auth` from `server.py`.
 *
 * Either way, what is proven is control of the key, not of the account: on a
 * multisig account a signer below the threshold still verifies.
 */
function memoText(memo: Memo): string | null {
  if (memo.type !== 'text') return null;
  const value = memo.value;
  if (value === null || value === undefined) return null;
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value);
}

@Injectable()
export class WalletAuthService {
  /** Issues and recognises the server's own sign-in challenges (`/api/auth/challenge*`). */
  readonly challenges: AuthChallenges;
  /** Issues and checks SEP-53 sign-in messages (`/api/auth/sep53-challenge`). */
  readonly signIn: SignInMessages;

  constructor(
    private readonly store: TaskStore,
    @Inject(SESSION_TOKENS) private readonly tokens: SessionTokens,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {
    this.challenges = new AuthChallenges(tokens.deriveKey('wallet-auth-challenge'));
    this.signIn = new SignInMessages(tokens.deriveKey('wallet-sep53-sign-in'));
  }

  /**
   * Validate a SEP-53 sign-in: the message must be one this server issued for this account, an accepted
   * audience and this network, inside its five-minute window, signed by the account's key, and not used before.
   * Throws `HttpError` (401 for a message that is not valid now, 403 for a bad signature).
   */
  async validateSignInMessage(publicKey: string, message: string, signature: string): Promise<void> {
    if (!publicKey || !message || !signature) throw new HttpError(400, 'Missing publicKey, message or signature');
    const problem = this.signIn.problem(
      message,
      publicKey,
      this.settings.escrowV2.authAudiences,
      this.settings.stellar.network,
    );
    if (problem) throw new HttpError(401, problem);
    if (!verifyWalletSignature(publicKey, message, signature)) throw new HttpError(403, 'Invalid wallet signature');
    const nonce = /^Nonce: (.+)$/m.exec(message)?.[1] ?? '';
    if (!(await this.store.claimNonce(`sep53-${nonce}`))) throw new HttpError(401, 'This sign-in message was already used');
  }

  /** Whether the opaque-challenge sign-ins (`/api/auth/challenge`, `/api/auth/challenge-tx`) are still accepted. */
  get legacyChallengesEnabled(): boolean {
    return this.settings.legacyWalletChallenges;
  }

  /**
   * Validate a signed wallet challenge; throws `HttpError` on failure.
   *
   * The challenge must be one this server issued, for this public key or
   * for none, less than five minutes ago (401 otherwise: the original took
   * any string). Then one of its two nonce slots is consumed, atomically and
   * before the signature is checked (401 once both are used). Format 1 is a SEP-53 message signature; Format 2 a signed
   * challenge transaction carrying the challenge in its memo and in a
   * `manage_data auth_challenge` op (never submitted).
   */
  async validateSignedChallenge(
    publicKey: string,
    challenge: string,
    signature: string,
    signedXdr: string,
  ): Promise<void> {
    if (!this.settings.legacyWalletChallenges) {
      throw new HttpError(410, 'Opaque challenges are retired: sign in with /api/auth/sep53-challenge');
    }
    if (!publicKey || !challenge) throw new HttpError(400, 'Missing publicKey or challenge');
    if (!signature && !signedXdr) throw new HttpError(400, 'Missing signature or signedXdr');
    if (!this.challenges.verify(challenge, publicKey)) {
      throw new HttpError(401, 'Challenge was not issued by this server or has expired');
    }

    if (!(await this.store.claimNonce(`auth-challenge-${challenge}`))) {
      if (!(await this.store.claimNonce(`auth-challenge-2-${challenge}`))) {
        throw new HttpError(401, 'Challenge already used or expired');
      }
    }

    if (signedXdr) {
      let tx: Transaction;
      try {
        const envelope = TransactionBuilder.fromXDR(signedXdr, this.settings.stellar.passphrase);
        // A fee-bump envelope is not a challenge transaction.
        if (envelope instanceof FeeBumpTransaction) throw new Error('fee bump');
        tx = envelope;
      } catch {
        throw new HttpError(400, 'Malformed signedXdr');
      }
      if (tx.source !== publicKey) {
        throw new HttpError(403, 'Signed XDR source account does not match claimed publicKey');
      }
      const hash = tx.hash();
      let signer: Keypair | null = null;
      try {
        signer = Keypair.fromPublicKey(publicKey);
      } catch {
        signer = null;
      }
      const verified =
        signer !== null &&
        tx.signatures.some((sig) => {
          try {
            return signer!.verify(hash, sig.signature);
          } catch {
            return false;
          }
        });
      if (!verified) throw new HttpError(403, 'Signed XDR not signed by claimed publicKey');

      if (memoText(tx.memo) !== challenge) {
        throw new HttpError(403, 'Signed XDR memo does not match claimed challenge');
      }
      const found = tx.operations.some((op) => {
        if (op.type !== 'manageData' || op.name !== 'auth_challenge') return false;
        const value = op.value;
        const text = value === undefined || value === null ? value : Buffer.from(value).toString('utf8');
        return text === challenge;
      });
      if (!found) throw new HttpError(403, 'Signed XDR missing required manage_data auth_challenge op');
      return;
    }

    if (!verifyWalletSignature(publicKey, challenge, signature)) {
      throw new HttpError(403, 'Invalid wallet signature');
    }
  }

  /** Verify a session JWT; 401 with the original messages on failure. */
  verifyBearer(token: string): string {
    try {
      return this.tokens.verify(token);
    } catch (error) {
      if (error instanceof SessionTokenError && error.expired) {
        throw new HttpError(401, 'Session token expired. Sign in again.');
      }
      throw new HttpError(401, 'Invalid session token.');
    }
  }

  /** The `_wallet_auth` dependency: returns the authenticated public key. */
  async authenticate(req: Request): Promise<string> {
    const authHeader = req.header('authorization') ?? '';
    if (authHeader.startsWith('Bearer ')) return this.verifyBearer(authHeader.slice(7).trim());

    const header = req.header('x-wallet-auth');
    if (!header) {
      throw new HttpError(
        401,
        'Authentication required. Use Authorization: Bearer <token> ' +
          '(exchange via POST /api/auth/session) or X-Wallet-Auth header.',
      );
    }
    let publicKey: unknown;
    let challenge: unknown;
    let signature: unknown;
    let signedXdr: unknown;
    let message: unknown;
    try {
      const data: unknown = JSON.parse(pyB64decode(header).toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object');
      const record = data as Record<string, unknown>;
      publicKey = record.publicKey ?? '';
      challenge = record.challenge ?? '';
      signature = record.signature ?? '';
      signedXdr = record.signedXdr ?? '';
      message = record.message ?? '';
    } catch {
      throw new HttpError(400, 'Malformed X-Wallet-Auth header');
    }
    if (message) {
      await this.validateSignInMessage(String(publicKey ?? ''), String(message), String(signature ?? ''));
      return String(publicKey);
    }
    await this.validateSignedChallenge(
      String(publicKey ?? ''),
      String(challenge ?? ''),
      String(signature ?? ''),
      String(signedXdr ?? ''),
    );
    return String(publicKey);
  }
}
