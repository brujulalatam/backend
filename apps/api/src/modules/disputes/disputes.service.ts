import { Injectable, Logger } from '@nestjs/common';
import type { Person } from '@brujula/code-review';
import { ApiError, type Page, type PageWindow, pageOf } from '@brujula/http';
import { parseUsdc } from '@/marketplace/common/usdc';
import { PaymentFlow } from '@/marketplace/trustless-work/payment-flow';
import { PaymentsStore } from '@/marketplace/trustless-work/payments.store';
import { PaymentViews } from '@/modules/payments/payment-views';
import type { PaymentDetail } from '@/modules/payments/payments.interfaces';

@Injectable()
export class DisputesService {
  private readonly logger = new Logger('Disputes');

  constructor(
    private readonly flow: PaymentFlow,
    private readonly store: PaymentsStore,
    private readonly views: PaymentViews,
  ) {}

  async list(query: PageWindow & { state: 'open' | 'decided' }): Promise<Page<PaymentDetail>> {
    const { items, total } = await this.store.listDisputes(query.state === 'open', query);
    return pageOf(await Promise.all(items.map((payment) => this.views.detail(payment))), total, query);
  }

  async get(id: string): Promise<PaymentDetail> {
    const payment = await this.store.get(id);
    if (payment?.dispute_kind !== 'quality') throw new ApiError('payment_not_found');
    return this.views.detail(payment);
  }

  async decide(person: Person, id: string, { client_amount_usdc: amount, note }: { client_amount_usdc: string; note: string }): Promise<PaymentDetail> {
    const by = person.user.login;
    const payment = await this.flow.decide(id, Number(amount) ? parseUsdc(amount) : 0n, { by, note });
    this.logger.log(`${id}: ${by} gave ${amount} USDC back to the client`);
    return this.views.detail(payment);
  }
}
