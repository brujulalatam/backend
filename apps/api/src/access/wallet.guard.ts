import { type CanActivate, createParamDecorator, type ExecutionContext, Injectable } from '@nestjs/common';
import type { ApiRequest } from '@brujula/http';
import { WalletAccess } from '@/access/wallet-access';

type WalletRequest = ApiRequest & { wallet?: string };

const requestOf = (context: ExecutionContext) => context.switchToHttp().getRequest<WalletRequest>();

/** Which wallet the session of the request belongs to; 401 without a valid one. */
@Injectable()
export class WalletGuard implements CanActivate {
  constructor(private readonly access: WalletAccess) {}

  canActivate(context: ExecutionContext): boolean {
    const request = requestOf(context);
    request.wallet = this.access.signedIn(request);
    return true;
  }
}

/** After `WalletGuard`, on what takes money for an agent's work or starts it. Results and refunds stay open. */
@Injectable()
export class ApprovedWalletGuard implements CanActivate {
  constructor(private readonly access: WalletAccess) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await this.access.requireApproved(requestOf(context).wallet ?? '');
    return true;
  }
}

/** The wallet signed in: `@CurrentWallet() wallet: string`. */
export const CurrentWallet = createParamDecorator((_: unknown, context: ExecutionContext) => requestOf(context).wallet);
