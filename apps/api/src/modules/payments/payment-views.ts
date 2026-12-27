import { Inject, Injectable } from '@nestjs/common';
import { formatUsdc } from '@/marketplace/common/usdc';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { type DisputeKind, type Payment, PaymentsStore } from '@/marketplace/trustless-work/payments.store';
import type { PaymentDetail, PaymentOutcome, PaymentSummary } from '@/modules/payments/payments.interfaces';
import { explorer } from '@/modules/shared/explorer';

/** A payment as the API tells it, for its client and for whoever decides its dispute. */
@Injectable()
export class PaymentViews {
  private readonly pages: ReturnType<typeof explorer>;

  constructor(
    private readonly store: PaymentsStore,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {
    this.pages = explorer(settings.stellar.network);
  }

  summary(payment: Payment): PaymentSummary {
    const reviewEnds = this.settings.trustlessWork.releaseAfterReview && payment.delivered_at > 0;
    return {
      id: payment.id,
      agent: payment.handle,
      client: payment.client,
      task: payment.task_text,
      amount_usdc: formatUsdc(payment.amount),
      status: payment.status,
      work: payment.work,
      outcome: outcomeOf(payment),
      contract_id: payment.contract_id || null,
      contract_url: payment.contract_id ? this.pages.contract(payment.contract_id) : null,
      created_at: payment.created_at,
      funded_at: payment.funded_at || null,
      deadline: payment.deadline || null,
      delivered_at: payment.delivered_at || null,
      review_ends_at: reviewEnds ? payment.delivered_at + payment.review_seconds : null,
      closed_at: payment.closed_at || null,
      dispute: payment.disputed_at
        ? {
            // A dispute somebody opened without us has no kind: the client is the only one who could.
            kind: (payment.dispute_kind || 'quality') as DisputeKind,
            reason: payment.dispute_reason,
            note: payment.resolution_note,
            opened_at: payment.disputed_at,
          }
        : null,
      client_amount_usdc: payment.status === 'resolved' && payment.client_amount ? formatUsdc(payment.client_amount) : null,
      roles: {
        service_provider: payment.service_provider,
        receiver: payment.receiver,
        resolver: payment.resolver,
        platform: payment.platform,
      },
    };
  }

  async detail(payment: Payment, stale = false): Promise<PaymentDetail> {
    const delivered = payment.work === 'delivered';
    const sent = (await this.store.txs(payment.id)).filter((tx) => tx.status === 'success').reverse();
    return {
      ...this.summary(payment),
      output: delivered ? payment.output : null,
      evidence_hash: delivered ? payment.evidence_hash : null,
      transactions: sent.map(({ step, hash, created_at }) => ({ step, hash, at: Math.trunc(created_at), url: this.pages.tx(hash) })),
      stale,
    };
  }
}

/** Our own disputes have one possible result; a person's decision is told by the split. */
export function outcomeOf(payment: Payment): PaymentOutcome | null {
  if (payment.status === 'released') return 'paid';
  if (payment.status !== 'resolved') return null;
  if (payment.dispute_kind === 'review_elapsed' || payment.client_amount === '0') return 'paid';
  if (payment.dispute_kind !== 'quality' || payment.client_amount === payment.amount) return 'refunded';
  return 'split';
}
