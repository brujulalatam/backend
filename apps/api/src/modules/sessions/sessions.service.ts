import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import {
  type IssuedSession,
  isProblem,
  REFRESH_CLAIM_PREFIX,
  REVOKED_SESSION_PREFIX,
  SESSION_TOKENS,
  type SessionTokens,
} from '@/marketplace/auth/session-tokens';
import { parseSignInMessage, SignInMessages } from '@/marketplace/auth/sign-in-message';
import { verifyWalletSignature } from '@/marketplace/auth/wallet-signature';
import { nowSeconds } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { TaskStore } from '@/marketplace/store/task-store';
import type { Challenge, SignedMessage, WalletSession } from '@/modules/sessions/sessions.interfaces';

/** How long a used refresh token is taken for two tabs renewing at once rather than for a copy. */
const REUSE_GRACE_SECONDS = 60;

@Injectable()
export class SessionsService {
  private readonly messages: SignInMessages;

  constructor(
    private readonly store: TaskStore,
    @Inject(SESSION_TOKENS) private readonly tokens: SessionTokens,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {
    this.messages = new SignInMessages(tokens.deriveKey('wallet-sep53-sign-in'));
  }

  challenge(wallet: string, site: string): Challenge {
    const audience = site.trim().replace(/\/+$/, '');
    const allowed = this.settings.escrowV2.authAudiences;
    if (!allowed.includes(audience)) throw new ApiError('audience_not_allowed', { data: { allowed } });
    const { message, fields } = this.messages.issue(wallet, audience, this.settings.stellar.network);
    return {
      message,
      nonce: fields.nonce,
      audience,
      network: fields.network,
      issued_at: fields.issuedAt,
      expires_at: fields.expiresAt,
      expires_in: fields.expiresAt - fields.issuedAt,
    };
  }

  /** The message must be one this server made for this wallet, on time, signed by its key and not used before. */
  async start({ wallet, message, signature }: SignedMessage): Promise<WalletSession> {
    const reason = this.messages.problem(message, wallet, this.settings.escrowV2.authAudiences, this.settings.stellar.network);
    if (reason) throw new ApiError('sign_in_message_invalid', { data: { reason } });
    if (!verifyWalletSignature(wallet, message, signature)) throw new ApiError('wallet_signature_invalid');
    const { nonce } = parseSignInMessage(message)!;
    if (!(await this.store.claimNonce(`sep53-${nonce}`))) throw new ApiError('sign_in_message_used');
    return sessionOf(this.tokens.startSession(wallet));
  }

  async renew(refreshToken: string): Promise<WalletSession> {
    const claims = this.tokens.readRefresh(refreshToken);
    if (isProblem(claims)) throw new ApiError(claims.problem === 'expired' ? 'session_expired' : 'refresh_token_invalid');
    await this.requireOpen(claims.sid);
    if (!(await this.store.claimNonce(`${REFRESH_CLAIM_PREFIX}${claims.jti}`))) await this.refuseUsed(claims.jti, claims.sid);
    // A sign-out between the first check and the claim must win.
    await this.requireOpen(claims.sid);
    const session = this.tokens.continueSession(claims);
    if (isProblem(session)) throw new ApiError('session_expired');
    return sessionOf(session);
  }

  /** Closes the session of a token, access or refresh, expired or not. Anything else changes nothing. */
  async close(token: string | null): Promise<void> {
    const sid = token && this.tokens.sessionIdOf(token);
    if (sid) await this.store.claimNonce(`${REVOKED_SESSION_PREFIX}${sid}`);
  }

  private async requireOpen(sid: string): Promise<void> {
    if (await this.store.nonceSeenAt(`${REVOKED_SESSION_PREFIX}${sid}`)) throw new ApiError('session_closed');
  }

  private async refuseUsed(jti: string, sid: string): Promise<never> {
    const usedAt = (await this.store.nonceSeenAt(`${REFRESH_CLAIM_PREFIX}${jti}`)) ?? 0;
    if (nowSeconds() - usedAt <= REUSE_GRACE_SECONDS) throw new ApiError('refresh_token_in_use');
    // It was copied: the tokens of the thief and the ones of the owner stop renewing alike.
    await this.store.claimNonce(`${REVOKED_SESSION_PREFIX}${sid}`);
    throw new ApiError('session_closed');
  }
}

function sessionOf(session: IssuedSession): WalletSession {
  return {
    token: session.token,
    token_type: 'Bearer',
    expires_in: session.expiresIn,
    refresh_token: session.refreshToken,
    refresh_expires_in: session.refreshExpiresIn,
  };
}
