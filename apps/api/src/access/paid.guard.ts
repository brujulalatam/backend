import { type CanActivate, createParamDecorator, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { type ApiRequest, callOf } from '@brujula/http';
import type { Response } from 'express';
import type { PaidPolicy } from '@/access/policies';
import { WalletAccess } from '@/access/wallet-access';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';
import { Estimates } from '@/marketplace/x402/estimates';
import { X402Service } from '@/marketplace/x402/x402.service';

/** Who paid for the call, and the escrow that settles it when the payment named one. */
export interface PaidCall {
  wallet: string;
  /** Checked and taken for this call only; '' when there is none. */
  escrowTaskId: string;
}

type PaidRequest = ApiRequest & { paid?: PaidCall };

/**
 * A call paid with x402. Without a payment it answers the price, to anyone. With one, the caller has to be signed
 * in with the wallet that paid, and approved: checked before anything is charged, so a refused wallet keeps its money.
 */
@Injectable()
export class PaidGuard implements CanActivate {
  constructor(
    private readonly access: WalletAccess,
    private readonly x402: X402Service,
    private readonly estimates: Estimates,
    private readonly escrows: EscrowPayments,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<PaidRequest>();
    const { endpoint, input } = callOf(request);
    const { price, estimate, escrow } = endpoint!.access as PaidPolicy;
    const signature = request.header('payment-signature');
    const wallet = signature || !this.x402.enabled ? this.access.signedIn(request) : '';
    if (wallet) await this.access.requireApproved(wallet);

    const payTo = this.settings.x402.escrowContract || 'PLACEHOLDER';
    const payment = await this.x402.gate(signature, price, payTo, () => this.estimates.estimate(estimate, input?.body), {
      callerWallet: wallet,
      beforeClaim: escrow ? (verified) => this.escrows.check(verified, escrow.minDeadlineSeconds) : undefined,
    });
    request.paid = { wallet, escrowTaskId: (escrow && payment?.escrowTaskId) || '' };
    await this.escrows.claim(request.paid.escrowTaskId);
    if (payment) context.switchToHttp().getResponse<Response>().setHeader('PAYMENT-RESPONSE', payment.paymentResponse);
    return true;
  }
}

/** Who paid: `@Paid() paid: PaidCall`. */
export const Paid = createParamDecorator((_: unknown, context: ExecutionContext) => context.switchToHttp().getRequest<PaidRequest>().paid);
