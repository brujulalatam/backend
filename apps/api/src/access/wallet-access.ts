import { Inject, Injectable } from '@nestjs/common';
import { AccessService } from '@brujula/code-review';
import { ApiError, type ApiRequest, bearerToken, setCaller } from '@brujula/http';
import { isProblem, SESSION_TOKENS, type SessionTokens } from '@/marketplace/auth/session-tokens';

/** Which wallet a request comes from, and whether the person behind it was approved. */
@Injectable()
export class WalletAccess {
  constructor(
    @Inject(SESSION_TOKENS) private readonly tokens: SessionTokens,
    private readonly access: AccessService,
  ) {}

  /** The wallet of a session token; refuses one that is not valid now. */
  walletOf(token: string): string {
    const session = this.tokens.verify(token);
    if (isProblem(session)) throw new ApiError(session.problem === 'expired' ? 'wallet_session_expired' : 'wallet_session_invalid');
    return session.wallet;
  }

  /** The wallet signed in, noted for the record of operations. */
  signedIn(request: ApiRequest): string {
    const token = bearerToken(request);
    if (!token) throw new ApiError('wallet_session_required');
    const wallet = this.walletOf(token);
    setCaller(request, { kind: 'wallet', id: wallet });
    return wallet;
  }

  /**
   * Paying does not cover what an agent costs the team (testnet USDC is free), so only wallets of people an
   * administrator approved may run one.
   */
  async requireApproved(wallet: string): Promise<void> {
    if (!(await this.access.walletApproved(wallet))) throw new ApiError('wallet_not_approved');
  }
}
