import { Res } from '@nestjs/common';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Response } from 'express';
import { CurrentWallet } from '@/access/wallet.guard';
import {
  createPayment,
  downloadPaymentDelivery,
  executePayment,
  getPayment,
  getPaymentEvidence,
  getPaymentsConfig,
  listPayments,
  PAYMENTS,
  preparePaymentStep,
  submitPaymentStep,
} from '@/modules/payments/payments.docs';
import { PaymentsService } from '@/modules/payments/payments.service';
import { EventStream } from '@/modules/shared/event-stream';

@UnavailableActions({
  update: 'What was agreed does not change: the contract holds it. Its steps are at POST /api/v2/payments/:id/transactions.',
  remove: 'Payments are kept, so their history can always be read. One without money does nothing.',
})
@ApiResource(PAYMENTS)
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @ApiEndpoint(getPaymentsConfig)
  config() {
    return this.payments.config();
  }

  @ApiEndpoint(listPayments)
  list(@CurrentWallet() wallet: string, @Input() { query }: InputOf<typeof listPayments>) {
    return this.payments.list(wallet, query);
  }

  @ApiEndpoint(createPayment)
  create(@CurrentWallet() wallet: string, @Input() { body }: InputOf<typeof createPayment>) {
    return this.payments.create(wallet, body);
  }

  @ApiEndpoint(getPayment)
  get(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof getPayment>) {
    return this.payments.get(wallet, params.id);
  }

  @ApiEndpoint(preparePaymentStep)
  prepareStep(@CurrentWallet() wallet: string, @Input() { params, body }: InputOf<typeof preparePaymentStep>) {
    return this.payments.prepareStep(wallet, params.id, body);
  }

  @ApiEndpoint(submitPaymentStep)
  submitStep(@CurrentWallet() wallet: string, @Input() { params, body }: InputOf<typeof submitPaymentStep>) {
    return this.payments.submitStep(wallet, params.id, body.signed_xdr);
  }

  @ApiEndpoint(executePayment)
  async execute(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof executePayment>, @Res() response: Response) {
    const payment = await this.payments.start(wallet, params.id);
    return EventStream.run(response, (stream) => this.payments.run(payment, stream));
  }

  @ApiEndpoint(getPaymentEvidence)
  evidence(@Input() { params }: InputOf<typeof getPaymentEvidence>) {
    return this.payments.evidence(params.id);
  }

  @ApiEndpoint(downloadPaymentDelivery)
  package(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof downloadPaymentDelivery>) {
    return this.payments.package(wallet, params.id);
  }
}
