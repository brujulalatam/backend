import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import { AccessStore, type LinkedWallet } from '@/access/access.store';
import { type SessionKeys, deriveSessionKeys } from '@/auth/crypto';
import { type SessionContext, SessionsStore } from '@/auth/sessions.store';
import type { CodeReviewConfig } from '@/config';
import { CODE_REVIEW_CONFIG } from '@/tokens';
import type { AccessStatus, WebUser } from '@/types';

export interface Person {
  user: WebUser;
  status: AccessStatus;
  /** Their session here, with their GitHub token for this request only. */
  session: SessionContext;
}

/**
 * The waitlist for the rest of the API: everything that runs an agent on the team's budget asks here.
 * People are GitHub accounts. Routes that only know a wallet (it is what pays) ask about the person who
 * linked it, so taking someone's access away stops their wallets too.
 */
@Injectable()
export class AccessService {
  private readonly keys: SessionKeys | null;

  constructor(
    private readonly access: AccessStore,
    private readonly sessions: SessionsStore,
    @Inject(CODE_REVIEW_CONFIG) config: CodeReviewConfig,
  ) {
    this.keys = config.sessionSecret ? deriveSessionKeys(config.sessionSecret) : null;
  }

  /** Whose GitHub session a bearer token is, or null when it is none. */
  async person(token: string | null | undefined): Promise<Person | null> {
    if (!this.keys) throw new ApiError('not_configured');
    if (!token || token.length > 200) return null;
    const session = await this.sessions.authenticate(token, this.keys);
    return session ? { user: session.user, status: await this.access.status(session.user.id), session } : null;
  }

  /** Whether a GitHub user is one of `CODE_REVIEW_ADMIN_IDS`. */
  isAdmin(userId: number): boolean {
    return this.access.isAdmin(userId);
  }

  /** The caller must have proven control of both the GitHub account and the wallet. */
  linkWallet(userId: number, wallet: string): Promise<void> {
    return this.access.linkWallet(userId, wallet);
  }

  /** False when the wallet is not of this person. */
  unlinkWallet(userId: number, wallet: string): Promise<boolean> {
    return this.access.unlinkWallet(userId, wallet);
  }

  wallets(userId: number): Promise<LinkedWallet[]> {
    return this.access.wallets(userId);
  }

  walletApproved(wallet: string): Promise<boolean> {
    return this.access.walletApproved(wallet);
  }
}
