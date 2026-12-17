import { type CanActivate, type ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { stateOf } from '@/marketplace/http/request-context';
import { WalletAuthService } from '@/marketplace/auth/wallet-auth.service';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';
import { Estimates, type EstimateKind } from '@/marketplace/x402/estimates';
import { X402Service } from '@/marketplace/x402/x402.service';

/**
 * Route guards standing in for the FastAPI dependencies of the original:
 * `x402_gate(...)` and `Depends(_wallet_auth)`. Guards run after the
 * middlewares and before body validation, which is the order FastAPI used
 * (dependencies first, then the body), so an unauthenticated or unpaid
 * request gets 401/402 rather than 422.
 */
export interface X402Options {
  price: string;
  estimate?: EstimateKind;
  /**
   * The route settles or refunds the escrow named by the PAYMENT-SIGNATURE
   * `task_id`: check that escrow and claim it once (see `EscrowPayments`).
   * `minDeadlineSeconds` is how far away its deadline must be, enough for the
   * work and the settlement to finish before the caller could refund it.
   */
  escrow?: { minDeadlineSeconds: number };
}

export const X402_GATE = 'marketplace:x402';
export const X402Gate = (options: X402Options) => SetMetadata(X402_GATE, options);

@Injectable()
export class X402Guard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly x402: X402Service,
    private readonly estimates: Estimates,
    private readonly auth: WalletAuthService,
    private readonly escrowPayments: EscrowPayments,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const options = this.reflector.get<X402Options | undefined>(X402_GATE, context.getHandler());
    if (!options) return true;
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const payTo = this.settings.x402.escrowContract || 'PLACEHOLDER';
    const estimate = options.estimate
      ? () => this.estimates.estimate(options.estimate as EstimateKind, req.body)
      : null;
    const signature = req.header('payment-signature');
    // A payment is only accepted from the wallet that made it: the caller
    // proves it with a session or a signed challenge before the payment is
    // verified (the 402 quote, without a signature, stays open to anyone).
    const callerWallet = this.x402.enabled && signature ? await this.auth.authenticate(req) : null;
    const escrow = options.escrow;
    const payment = await this.x402.gate(signature, options.price, payTo, estimate, {
      callerWallet,
      beforeClaim: escrow ? (verified) => this.escrowPayments.check(verified, escrow.minDeadlineSeconds) : undefined,
    });
    if (payment && escrow) await this.escrowPayments.claim(payment.escrowTaskId);
    if (payment && !escrow) payment.escrowTaskId = '';
    stateOf(req).payment = payment;
    if (payment) res.setHeader('PAYMENT-RESPONSE', payment.paymentResponse);
    return true;
  }
}

@Injectable()
export class WalletAuthGuard implements CanActivate {
  constructor(private readonly auth: WalletAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    stateOf(req).wallet = await this.auth.authenticate(req);
    return true;
  }
}
