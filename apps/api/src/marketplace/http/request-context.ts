import type { Request } from 'express';
import type { PaymentContext } from '@/marketplace/x402/x402.service';

/**
 * Per-request state the original kept on `request.state`: the x402 payment
 * (escrow task id, payer wallet, tx hash) and the wallet-auth result.
 */
export interface MarketplaceState {
  payment?: PaymentContext | null;
  wallet?: string;
}

export type MarketplaceRequest = Request & { marketplace?: MarketplaceState };

export function stateOf(req: Request): MarketplaceState {
  const typed = req as MarketplaceRequest;
  if (!typed.marketplace) typed.marketplace = {};
  return typed.marketplace;
}

/**
 * `_get_wallet(request)`: the wallet a paid task is bound to. The gate only
 * lets a payment through when its payer is the authenticated caller, so this
 * is that wallet; "" when x402 is off.
 */
export function paymentWallet(req: Request): string {
  const payment = stateOf(req).payment;
  return payment?.callerWallet || payment?.walletAddress || '';
}

/**
 * `request.state.escrow_task_id`, or "". Only set on routes declared with
 * `X402Gate({ escrow })`, after the escrow was checked and claimed for this
 * call.
 */
export function escrowTaskId(req: Request): string {
  return stateOf(req).payment?.escrowTaskId ?? '';
}

/** The authenticated wallet set by `WalletAuthGuard`. */
export function authWallet(req: Request): string {
  const wallet = stateOf(req).wallet;
  if (!wallet) throw new Error('WalletAuthGuard did not run for this route');
  return wallet;
}
