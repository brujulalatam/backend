import { Inject, Injectable, Logger, type StreamableFile } from '@nestjs/common';
import { ApiError, type Page, type PageWindow, pageOf } from '@brujula/http';
import { errorMessage } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { deliveryKeys } from '@/marketplace/escrow-v2/delivery.service';
import { TRUSTLESS_WORK_FEE_BPS } from '@/marketplace/trustless-work/escrow-state';
import { type BuiltTransaction, type ClientStep, PaymentFlow } from '@/marketplace/trustless-work/payment-flow';
import { type Payment, type PaymentStatus, PaymentsStore } from '@/marketplace/trustless-work/payments.store';
import { PaymentViews } from '@/modules/payments/payment-views';
import type { PaymentDetail, PaymentsConfig, PaymentSummary } from '@/modules/payments/payments.interfaces';
import type { EventStream } from '@/modules/shared/event-stream';
import { type Evidence, evidenceOf, zipFile } from '@/modules/shared/evidence';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger('Payments');

  constructor(
    private readonly flow: PaymentFlow,
    private readonly store: PaymentsStore,
    private readonly views: PaymentViews,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  config(): PaymentsConfig {
    const { stellar, trustlessWork } = this.settings;
    const enabled = this.flow.enabled();
    return {
      enabled,
      provider: 'Trustless Work',
      network: stellar.network,
      network_passphrase: stellar.passphrase,
      rpc_url: stellar.publicRpcUrl,
      usdc_issuer: trustlessWork.usdcIssuer,
      usdc_contract: trustlessWork.usdcContract,
      platform: trustlessWork.platformAddress || null,
      resolver: this.flow.resolver()?.publicKey() ?? null,
      wasm_hashes: [...trustlessWork.wasmHashes],
      fee_bps: TRUSTLESS_WORK_FEE_BPS,
      delivery_seconds: trustlessWork.deliverySeconds,
      review_seconds: trustlessWork.reviewSeconds,
      release_after_review: trustlessWork.releaseAfterReview,
      agents: enabled ? [...deliveryKeys().keys()].sort() : [],
    };
  }

  async list(wallet: string, query: PageWindow & { status?: PaymentStatus }): Promise<Page<PaymentSummary>> {
    const { items, total } = await this.store.listForClient(wallet, query);
    return pageOf(items.map((payment) => this.views.summary(payment)), total, query);
  }

  async create(wallet: string, { agent, task }: { agent: string; task: string }): Promise<PaymentDetail> {
    return this.views.detail(await this.flow.create(wallet, agent, task));
  }

  async get(wallet: string, id: string): Promise<PaymentDetail> {
    return this.latest(await this.own(wallet, id));
  }

  async prepareStep(wallet: string, id: string, { step, reason }: { step: ClientStep; reason?: string }): Promise<BuiltTransaction> {
    await this.own(wallet, id);
    return this.flow.build(id, step, reason);
  }

  async submitStep(wallet: string, id: string, signedXdr: string): Promise<PaymentDetail> {
    await this.own(wallet, id);
    return this.views.detail(await this.flow.submit(id, signedXdr));
  }

  /** Everything that can refuse, before the stream opens: the caller gets a normal answer. */
  async start(wallet: string, id: string): Promise<Payment> {
    await this.own(wallet, id);
    return this.flow.start(id);
  }

  async run(started: Payment, stream: EventStream): Promise<void> {
    const working = this.flow.work(started, (stage, message) => stream.send('log', message, { stage }));
    // What it delivered is already kept, and the keeper finishes the rest.
    await working.catch((error: unknown) => this.logger.error(`${started.id}: ${errorMessage(error)}`));
    const payment = await this.latest((await this.store.get(started.id)) ?? started);
    stream.send('complete', payment.status, payment);
  }

  async evidence(id: string): Promise<Evidence> {
    const payment = await this.store.get(id);
    if (!payment?.evidence_json || !payment.contract_id) throw new ApiError('delivery_not_found');
    const reading = this.flow.readContract(payment.contract_id).catch((cause: unknown) => {
      throw new ApiError('escrow_unreadable', { cause });
    });
    const [{ escrow }, zip] = await Promise.all([reading, this.store.deliverable(id)]);
    return evidenceOf(JSON.parse(payment.evidence_json), escrow.milestones[0]?.evidence || null, zip);
  }

  async package(wallet: string, id: string): Promise<StreamableFile> {
    const payment = await this.own(wallet, id);
    const zip = payment.work === 'delivered' ? await this.store.deliverable(id) : null;
    if (!zip) throw new ApiError('delivery_not_found');
    return zipFile(zip, id);
  }

  /** As Stellar has it now. The last thing we knew is better than nothing while it cannot be read. */
  private async latest(payment: Payment): Promise<PaymentDetail> {
    const synced = await this.flow.sync(payment).catch((error: unknown) => {
      this.logger.warn(`${payment.id}: ${errorMessage(error)}`);
      return null;
    });
    return this.views.detail(synced ?? payment, !synced);
  }

  /** Somebody else's looks the same as none. */
  private async own(wallet: string, id: string): Promise<Payment> {
    const payment = await this.store.get(id);
    if (payment?.client !== wallet) throw new ApiError('payment_not_found');
    return payment;
  }
}
