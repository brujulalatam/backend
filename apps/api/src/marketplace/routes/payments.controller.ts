import { Controller, Get, HttpCode, Inject, Logger, Param, Post, Query, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { AccessService } from '@brujula/code-review';
import type { Request, Response } from 'express';
import { errorMessage } from '@/marketplace/common/py';
import { formatUsdc, parseUsdc } from '@/marketplace/common/usdc';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { deliveryKeys } from '@/marketplace/escrow-v2/delivery.service';
import { verifyEvidence } from '@/marketplace/evidence/evidence-format';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { ApprovedWalletGuard, WalletAuthGuard } from '@/marketplace/http/guards';
import { RateLimiter } from '@/marketplace/http/rate-limiter';
import { authWallet } from '@/marketplace/http/request-context';
import { queryInt, validateBody } from '@/marketplace/http/validation';
import { bearerToken } from '@/marketplace/pm/pm.service';
import { explorerBase, sseEvent, startSse } from '@/marketplace/routes/support';
import { TRUSTLESS_WORK_FEE_BPS } from '@/marketplace/trustless-work/escrow-state';
import {
  CLIENT_STEPS,
  type ClientStep,
  MAX_REASON_CHARS,
  paymentError,
  PaymentsService,
} from '@/marketplace/trustless-work/payments.service';
import { type Payment, PaymentsStore } from '@/marketplace/trustless-work/payments.store';

const MAX_TASK_CHARS = 20_000;

const CreateSchema = { agent: { type: 'str' }, task: { type: 'str' } } as const;
const BuildSchema = { step: { type: 'str' }, reason: { type: 'str', nullable: true, default: null } } as const;
const SubmitSchema = { signed_xdr: { type: 'str' } } as const;
const DecisionSchema = { client_amount_usdc: { type: 'str' }, note: { type: 'str' } } as const;

/**
 * How a closed payment ended for the client. The server's own disputes have one possible result; a person's
 * decision is told by the split.
 */
function outcome(payment: Payment): 'paid' | 'refunded' | 'split' | null {
  if (payment.status === 'released') return 'paid';
  if (payment.status !== 'resolved') return null;
  if (payment.dispute_kind === 'review_elapsed' || payment.client_amount === '0') return 'paid';
  if (payment.dispute_kind !== 'quality' || payment.client_amount === payment.amount) return 'refunded';
  return 'split';
}

/**
 * Payments held by Trustless Work. The client's wallet signs every step that commits or pays money; these
 * routes prepare the transactions, relay the signed ones, run the agent and show how it went.
 */
@Controller('api/payments')
@UseFilters(DetailExceptionFilter)
export class PaymentsController {
  private readonly logger = new Logger('payments');

  constructor(
    private readonly payments: PaymentsService,
    private readonly store: PaymentsStore,
    private readonly access: AccessService,
    private readonly limiter: RateLimiter,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  /** What a browser needs to check a transaction before its wallet signs it. */
  @Get('config')
  config(): Record<string, unknown> {
    const { stellar, trustlessWork } = this.settings;
    const enabled = this.payments.enabled();
    return {
      enabled,
      provider: 'Trustless Work',
      network: stellar.network,
      network_passphrase: stellar.passphrase,
      rpc_url: stellar.publicRpcUrl,
      usdc_issuer: trustlessWork.usdcIssuer,
      usdc_contract: trustlessWork.usdcContract,
      platform: trustlessWork.platformAddress,
      resolver: this.payments.resolver()?.publicKey() ?? null,
      wasm_hashes: trustlessWork.wasmHashes,
      fee_bps: TRUSTLESS_WORK_FEE_BPS,
      delivery_seconds: trustlessWork.deliverySeconds,
      review_seconds: trustlessWork.reviewSeconds,
      release_after_review: trustlessWork.releaseAfterReview,
      /** Agents this server can deliver for. */
      agents: enabled ? [...deliveryKeys().keys()].sort() : [],
    };
  }

  @Get()
  @UseGuards(WalletAuthGuard)
  async list(@Req() req: Request, @Query('limit') limitParam: unknown): Promise<Record<string, unknown>> {
    const limit = Math.max(1, Math.min(queryInt(limitParam, 'limit', 25), 100));
    const rows = await this.store.listForClient(authWallet(req), limit);
    return { payments: rows.map((row) => this.summary(row)) };
  }

  @Post()
  @HttpCode(200)
  @UseGuards(WalletAuthGuard, ApprovedWalletGuard)
  async create(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(CreateSchema, req.body);
    this.limiter.hit(req, 'payments-create', '10/minute');
    const task = body.task.trim();
    if (!task || task.length > MAX_TASK_CHARS) throw paymentError(400, 'invalid_task', `The task must be 1-${MAX_TASK_CHARS} characters`);
    return this.detailOf(await this.payments.create(authWallet(req), body.agent.trim(), task));
  }

  // --- disputes, for Brújula's admins ------------------------------------------------------------------------

  @Get('disputes')
  async disputes(@Req() req: Request): Promise<Record<string, unknown>> {
    await this.requireAdmin(req);
    const rows = await this.store.openDisputes(100);
    return { payments: await Promise.all(rows.map((row) => this.detailOf(row))) };
  }

  /** Decide a dispute: how much goes back to the client. The rest is the agent's. */
  @Post(':id/decision')
  @HttpCode(200)
  async decide(@Param('id') id: string, @Req() req: Request): Promise<Record<string, unknown>> {
    const by = await this.requireAdmin(req);
    const body = validateBody(DecisionSchema, req.body);
    const note = body.note.trim();
    if (!note || note.length > MAX_REASON_CHARS) throw paymentError(400, 'note_required', `Explain the decision in 1-${MAX_REASON_CHARS} characters`);
    const payment = await this.payments.decide(id, parseUsdc(body.client_amount_usdc), { by, note });
    this.logger.log(`${id}: ${by} gave ${body.client_amount_usdc} USDC back to the client`);
    return this.detailOf(payment);
  }

  // --- one payment -------------------------------------------------------------------------------------------

  @Get(':id')
  @UseGuards(WalletAuthGuard)
  async detail(@Param('id') id: string, @Req() req: Request): Promise<Record<string, unknown>> {
    const payment = await this.own(id, req);
    try {
      return this.detailOf(await this.payments.sync(payment));
    } catch (error) {
      // The last known state is better than none while the ledger cannot be read.
      this.logger.warn(`${id}: ${errorMessage(error)}`);
      return { ...(await this.detailOf(payment)), stale: true };
    }
  }

  /** The unsigned transaction for the client's next step: deploy, fund, approve, release or dispute. */
  @Post(':id/transactions')
  @HttpCode(200)
  @UseGuards(WalletAuthGuard)
  async build(@Param('id') id: string, @Req() req: Request) {
    const payment = await this.own(id, req);
    const body = validateBody(BuildSchema, req.body);
    this.limiter.hit(req, 'payments-build', '20/minute');
    if (!Object.hasOwn(CLIENT_STEPS, body.step)) throw paymentError(400, 'unknown_step', `Unknown step '${body.step}'`);
    return this.payments.build(payment.id, body.step as ClientStep, body.reason ?? '');
  }

  @Post(':id/submit')
  @HttpCode(200)
  @UseGuards(WalletAuthGuard)
  async submit(@Param('id') id: string, @Req() req: Request): Promise<Record<string, unknown>> {
    const payment = await this.own(id, req);
    const body = validateBody(SubmitSchema, req.body);
    this.limiter.hit(req, 'payments-submit', '20/minute');
    return this.detailOf(await this.payments.submit(payment.id, body.signed_xdr));
  }

  /** Run the agent for a funded payment. Events: log, progress, and one last `complete` with the payment. */
  @Post(':id/execute')
  @UseGuards(WalletAuthGuard, ApprovedWalletGuard)
  async execute(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const payment = await this.own(id, req);
    this.limiter.hit(req, 'payments-execute', '10/minute');
    const started = await this.payments.start(payment.id);
    startSse(res);
    try {
      const done = await this.payments.work(started, (stage, message) => res.write(sseEvent('log', message, { stage })));
      res.end(sseEvent('complete', done.status, await this.detailOf(done)));
    } catch (error) {
      this.logger.error(`${id}: ${errorMessage(error)}`);
      // The keeper finishes it: the delivery is already stored.
      const current = (await this.store.get(id)) ?? started;
      res.end(sseEvent('complete', current.status, await this.detailOf(current)));
    }
  }

  /** The evidence document, checked against the hash the agent wrote on the contract. Open to anyone with the id. */
  @Get(':id/evidence')
  async evidence(@Param('id') id: string): Promise<Record<string, unknown>> {
    const payment = await this.store.get(id);
    if (!payment?.evidence_json || !payment.contract_id) throw paymentError(404, 'not_found', 'No delivery for this payment');
    const [{ escrow }, zip] = await Promise.all([this.payments.readContract(payment.contract_id), this.store.deliverable(id)]);
    const document = JSON.parse(payment.evidence_json) as Record<string, unknown>;
    const onChain = escrow.milestones[0]?.evidence || null;
    return { document, on_chain_hash: onChain, contract_id: payment.contract_id, verification: verifyEvidence(document, onChain, zip) };
  }

  @Get(':id/zip')
  @UseGuards(WalletAuthGuard)
  async zip(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const payment = await this.own(id, req);
    const zip = await this.store.deliverable(payment.id);
    if (!zip || payment.work !== 'delivered') throw paymentError(404, 'not_found', 'No delivery for this payment');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${payment.id}.zip"`);
    res.end(zip);
  }

  // --- helpers -----------------------------------------------------------------------------------------------

  /** A payment of the signed-in wallet. Somebody else's looks the same as none. */
  private async own(id: string, req: Request): Promise<Payment> {
    const payment = await this.store.get(id);
    if (!payment || payment.client !== authWallet(req)) throw paymentError(404, 'not_found', 'Payment not found');
    return payment;
  }

  /** The admin's GitHub login. */
  private async requireAdmin(req: Request): Promise<string> {
    const person = await this.access.person(bearerToken(req));
    if (!person) throw new HttpError(401, 'Sign in with GitHub');
    if (!this.access.isAdmin(person.user.id)) throw new HttpError(403, 'forbidden');
    return person.user.login;
  }

  private explorer(kind: 'tx' | 'contract', id: string): string {
    return `${explorerBase(this.settings.stellar.network)}/${kind}/${id}`;
  }

  private summary(payment: Payment): Record<string, unknown> {
    const reviewEnds = this.settings.trustlessWork.releaseAfterReview && payment.delivered_at > 0;
    return {
      id: payment.id,
      agent: payment.handle,
      client: payment.client,
      task: payment.task_text,
      amount_usdc: formatUsdc(payment.amount),
      status: payment.status,
      work: payment.work,
      outcome: outcome(payment),
      contract_id: payment.contract_id || null,
      contract_url: payment.contract_id ? this.explorer('contract', payment.contract_id) : null,
      created_at: payment.created_at,
      funded_at: payment.funded_at || null,
      deadline: payment.deadline || null,
      delivered_at: payment.delivered_at || null,
      /** When the agent is paid without an answer. Null when that is off. */
      review_ends_at: reviewEnds ? payment.delivered_at + payment.review_seconds : null,
      closed_at: payment.closed_at || null,
      dispute: payment.disputed_at
        ? { kind: payment.dispute_kind, reason: payment.dispute_reason, note: payment.resolution_note, opened_at: payment.disputed_at }
        : null,
      /** The client's part of a split, before Trustless Work's fee. */
      client_amount_usdc: payment.status === 'resolved' && payment.client_amount ? formatUsdc(payment.client_amount) : null,
      roles: {
        service_provider: payment.service_provider,
        receiver: payment.receiver,
        resolver: payment.resolver,
        platform: payment.platform,
      },
    };
  }

  private async detailOf(payment: Payment): Promise<Record<string, unknown>> {
    const delivered = payment.work === 'delivered';
    const txs = (await this.store.txs(payment.id)).filter((tx) => tx.status === 'success').reverse();
    return {
      ...this.summary(payment),
      output: delivered ? payment.output : null,
      evidence_hash: delivered ? payment.evidence_hash : null,
      transactions: txs.map((tx) => ({ step: tx.step, hash: tx.hash, at: Math.trunc(tx.created_at), url: this.explorer('tx', tx.hash) })),
    };
  }
}
