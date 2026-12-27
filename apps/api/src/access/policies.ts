import type { AccessPolicy, Endpoint, ErrorCode } from '@brujula/http';
import { PaidGuard } from '@/access/paid.guard';
import { ApprovedWalletGuard, WalletGuard } from '@/access/wallet.guard';
import type { EstimateKind } from '@/marketplace/x402/estimates';

const SESSION_ERRORS = ['wallet_session_required', 'wallet_session_invalid', 'wallet_session_expired'] as const satisfies ErrorCode[];

/** The owner of a wallet, about what is theirs. */
export const WALLET: AccessPolicy = {
  description: 'Needs the session of a wallet (`POST /api/v2/sessions`).',
  guards: [WalletGuard],
  security: 'walletSession',
  errors: SESSION_ERRORS,
};

/** What takes money for the work of an agent, or starts it. */
export const APPROVED_WALLET: AccessPolicy = {
  description: 'Needs the session of a wallet that an approved person linked (`PUT /api/v2/wallets/:wallet`).',
  guards: [WalletGuard, ApprovedWalletGuard],
  security: 'walletSession',
  errors: [...SESSION_ERRORS, 'wallet_not_approved'],
};

export interface PaidPolicy extends AccessPolicy {
  /** In USDC, when there is no estimate. */
  price: string;
  estimate: EstimateKind;
  /** The call is settled or refunded from the escrow the payment names, which has to outlive the work. */
  escrow?: { minDeadlineSeconds: number };
}

const PAYMENT_ERRORS = [
  'payment_required',
  'payment_malformed',
  'payment_rejected',
  'payment_failed_on_chain',
  'payment_unverified',
  'payer_unknown',
  'payer_mismatch',
  'payment_replayed',
  'not_configured',
] as const satisfies ErrorCode[];

const ESCROW_ERRORS = [
  'escrow_not_on_chain',
  'escrow_unreadable',
  'escrow_not_yours',
  'escrow_wrong_agent',
  'escrow_closed',
  'escrow_underfunded',
  'escrow_deadline_too_close',
  'escrow_already_used',
] as const satisfies ErrorCode[];

export function paid({ price, estimate, escrow }: Pick<PaidPolicy, 'price' | 'estimate' | 'escrow'>): PaidPolicy {
  return {
    price,
    estimate,
    escrow,
    description:
      `Paid with x402, from ${price} USDC. Without a payment it answers 402 with the price, to anyone. ` +
      'With one, it needs the session of the wallet that paid, linked by an approved person.',
    guards: [PaidGuard],
    security: 'walletSession',
    errors: [...SESSION_ERRORS, 'wallet_not_approved', ...PAYMENT_ERRORS, ...(escrow ? ESCROW_ERRORS : [])],
    inputFirst: true,
  };
}

/** The headers of a paid call, for its documentation. */
export const PAYMENT_HEADERS: NonNullable<Endpoint['headers']> = [
  { in: 'request', name: 'PAYMENT-SIGNATURE', description: 'The payment: base64 of the JSON the x402 protocol describes. Leave it out to ask for the price.' },
  { in: 'answer', name: 'PAYMENT-REQUIRED', description: 'With a 402: the price, base64 of the same quote that comes in `data.quote`.' },
  { in: 'answer', name: 'PAYMENT-RESPONSE', description: 'Once paid: base64 of `{ success, txHash }`.' },
];
