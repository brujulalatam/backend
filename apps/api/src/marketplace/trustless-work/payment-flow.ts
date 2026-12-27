import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApiError, attempt, invalidField } from '@brujula/http';
import { Account, Contract, Keypair, rpc, scValToNative, type Transaction } from '@stellar/stellar-sdk';
import { errorMessage, nowSeconds, sleep } from '@/marketplace/common/py';
import { formatUsdc } from '@/marketplace/common/usdc';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { DeliveryKeyMissing, deliveryKeys, DeliveryService, textDeliverable } from '@/marketplace/escrow-v2/delivery.service';
import {
  buildDeliverableZip,
  buildEvidenceDocument,
  canonicalEvidence,
  evidenceDocumentHash,
} from '@/marketplace/evidence/evidence-format';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { StellarChain } from '@/marketplace/stellar/chain';
import { buildEvidencePackage, verifyDelivery } from '@/marketplace/stellar/evidence';
import { simulateRead, tokenBalance, waitForTxConfirmation } from '@/marketplace/stellar/soroban';
import { ContractsV2 } from '@/marketplace/stellar/v2/contracts-v2';
import {
  checkEnvelope,
  EnvelopeError,
  exactArgs,
  type ExpectedCall,
  parseEnvelope,
} from '@/marketplace/trustless-work/envelope';
import {
  chainStatus,
  DELIVERED,
  type EscrowRecord,
  isDelivered,
  type PaymentTerms,
  termsMismatch,
} from '@/marketplace/trustless-work/escrow-state';
import {
  type DisputeKind,
  type Payment,
  type PaymentPatch,
  type PaymentStep,
  PaymentsStore,
} from '@/marketplace/trustless-work/payments.store';
import { TrustlessWorkClient, TrustlessWorkError } from '@/marketplace/trustless-work/trustless-work.client';

/** Steps the client's wallet signs, and the state the payment must be in for each. */
export const CLIENT_STEPS = {
  deploy: 'draft',
  fund: 'deployed',
  approve: 'delivered',
  release: 'approved',
  dispute: 'delivered',
} as const;
export type ClientStep = keyof typeof CLIENT_STEPS;

export interface BuiltTransaction {
  step: ClientStep;
  unsigned_xdr: string;
  hash: string;
  source: string;
  contract_id: string | null;
  network_passphrase: string;
}

/** Where an agent's run is, for the event stream. A page translates the stage. */
export type WorkStage = 'working' | 'recording' | 'returning';
export type Progress = (stage: WorkStage, message: string) => void;

export const CLOSED_STATUSES: ReadonlySet<Payment['status']> = new Set(['released', 'resolved']);
/** The states each kind of split may start from. A delivery that landed in time is never taken back. */
const SETTLES_FROM: Record<DisputeKind, readonly Payment['status'][]> = {
  agent_failed: ['funded', 'disputed'],
  deadline: ['funded', 'disputed'],
  review_elapsed: ['delivered', 'approved', 'disputed'],
  quality: ['disputed'],
};
const MIN_REASON_CHARS = 10;
export const MAX_REASON_CHARS = 2_000;
const DELIVERY_ATTEMPTS = 3;
const CATCH_UP_ATTEMPTS = 5;
const BUILD_ATTEMPTS = 3;
/** How long after the deposit the server starts the agent itself, if the client's page never did. */
const START_GRACE_SECONDS = 120;
/** The debate streams its rounds; it takes longer than a plain call allows. */
const STREAMED_AGENTS: ReadonlySet<string> = new Set(['adr-debate']);

/** The payment is not at the step this needs. */
function wrongState(payment: Payment): ApiError {
  return new ApiError('wrong_state', { data: { payment_status: payment.status } });
}

export function paymentTerms(payment: Payment, token: string): PaymentTerms {
  return {
    id: payment.id,
    client: payment.client,
    service_provider: payment.service_provider,
    receiver: payment.receiver,
    resolver: payment.resolver,
    platform: payment.platform,
    amount: BigInt(payment.amount),
    token,
  };
}

/**
 * The life of a payment held by Trustless Work.
 *
 * The client signs the deploy, the deposit, the approval and the release; this server only prepares and relays
 * those. It signs three things: the delivery (the agent's delivery key writes the evidence hash), a dispute with
 * that same key when the agent failed or ran out of time, and the split of a disputed payment with the resolver
 * key. The last two are what return the money without the client doing anything.
 *
 * Whatever Trustless Work's API answers, the contract on Stellar decides: every transaction is checked before it
 * is signed, and the state of a payment is always read back from the ledger.
 */
@Injectable()
export class PaymentFlow {
  private readonly logger = new Logger('trustless-work');
  /** What is being sent for each payment right now, one thing at a time. */
  private readonly busy = new Map<string, Promise<unknown>>();
  /** Seconds to wait for the ledger after a transaction was sent, or after Trustless Work refused to send it. */
  confirmation = { sent: 45, refused: 10 };

  constructor(
    private readonly chain: StellarChain,
    private readonly contracts: ContractsV2,
    private readonly delivery: DeliveryService,
    private readonly mcp: McpClient,
    private readonly store: PaymentsStore,
    private readonly api: TrustlessWorkClient,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  // --- configuration -----------------------------------------------------------------------------------------

  /** The key in the dispute resolver role. It can split a disputed payment and nothing else. */
  resolver(): Keypair | null {
    const secret = process.env.TRUSTLESS_WORK_RESOLVER_SECRET_KEY?.trim();
    return secret ? Keypair.fromSecret(secret) : null;
  }

  enabled(): boolean {
    const { platformAddress, wasmHashes } = this.settings.trustlessWork;
    // With real money, the code that will hold it has to be known.
    const codeKnown = wasmHashes.length > 0 || this.settings.stellar.network !== 'public';
    return Boolean(this.api.configured() && this.resolver() && platformAddress && codeKnown && this.contracts.configured());
  }

  requireEnabled(): void {
    if (!this.enabled()) throw new ApiError('not_configured');
  }

  // --- client actions ----------------------------------------------------------------------------------------

  /** A payment for one agent at its listed price. Nothing exists on Stellar until the client signs the deploy. */
  async create(client: string, handle: string, task: string): Promise<Payment> {
    this.requireEnabled();
    const resolver = this.resolver()!.publicKey();
    const agent = await this.contracts.read<{ payout: string; max_price: bigint; active: boolean } | null>('registry', 'terms', { handle });
    if (!agent?.active) throw new ApiError('agent_unavailable');
    const key = await this.delivery.keyFor(handle).catch((cause: unknown) => {
      if (!(cause instanceof DeliveryKeyMissing)) throw cause;
      this.logger.warn(cause.message);
      throw new ApiError('agent_unavailable', { cause });
    });
    const provider = key.publicKey();
    // The contract refuses a dispute from its resolver, so those accounts could never get their money back.
    if (client === resolver || client === provider) {
      throw new ApiError('wallet_has_role');
    }
    const amount = BigInt(agent.max_price);
    const [balance, payout] = await Promise.all([this.usdcBalance(client), this.usdcBalance(agent.payout)]);
    if (payout === null) throw new ApiError('agent_cannot_receive');
    if (balance === null || balance < amount) {
      throw new ApiError('insufficient_usdc', { data: { needed_usdc: formatUsdc(amount), balance_usdc: formatUsdc(balance ?? 0n) } });
    }
    return this.store.create({
      id: `pay-${randomBytes(12).toString('hex')}`,
      client,
      handle,
      task_text: task,
      amount: amount.toString(),
      service_provider: provider,
      receiver: agent.payout,
      resolver,
      platform: this.settings.trustlessWork.platformAddress!,
      delivery_seconds: this.settings.trustlessWork.deliverySeconds,
      review_seconds: this.settings.trustlessWork.reviewSeconds,
      created_at: this.now(),
    });
  }

  /** An unsigned transaction for the client's wallet, already checked against what the payment says. */
  async build(id: string, step: ClientStep, reason = ''): Promise<BuiltTransaction> {
    this.requireEnabled();
    const payment = await this.sync(await this.mustGet(id));
    if (payment.status !== CLIENT_STEPS[step]) throw wrongState(payment);
    if (step === 'dispute') {
      const text = reason.trim();
      if (text.length < MIN_REASON_CHARS || text.length > MAX_REASON_CHARS) {
        throw invalidField('reason', `The reason must be ${MIN_REASON_CHARS}-${MAX_REASON_CHARS} characters`, text ? 'length' : 'required');
      }
      await this.store.update(id, { dispute_reason: text });
    }
    const { xdr, expected } = await this.prepare(payment, step);
    const { hash } = await this.check(xdr, expected);
    await this.store.addTx({ hash, payment_id: id, step, signer: payment.client, created_at: nowSeconds() });
    return {
      step,
      unsigned_xdr: xdr,
      hash,
      source: payment.client,
      contract_id: payment.contract_id || null,
      network_passphrase: this.settings.stellar.passphrase,
    };
  }

  private async prepare(payment: Payment, step: ClientStep): Promise<{ xdr: string; expected: ExpectedCall }> {
    const { client, contract_id: contractId } = payment;
    const token = this.settings.trustlessWork.usdcContract;
    const terms = paymentTerms(payment, token);
    const call = (fn: string, checkArgs: ExpectedCall['checkArgs']): ExpectedCall => ({ source: client, contractId, fn, checkArgs });
    switch (step) {
      case 'deploy':
        return {
          xdr: await this.ask(() =>
            this.api.deploy(terms, {
              // Public on Stellar: it names the agent, never the job.
              title: `Agent Brujula: ${payment.handle}`,
              description: `Work by ${payment.handle}, paid on delivery. Payment ${payment.id}.`,
              milestone: 'Delivery. The evidence is the SHA-256 of its evidence document.',
            }),
          ),
          // Whatever contract is called, `requireKnownCode` checks what it created before anybody deposits.
          expected: { ...call('tw_new_single_release_escrow', (args) => this.checkDeploy(args, terms)), contractId: null },
        };
      case 'fund':
        return {
          xdr: await this.ask(() => this.api.fund(contractId, client, terms.amount)),
          expected: {
            ...call('fund_escrow', ([signer, escrow, amount, ...rest]) => {
              if (signer !== client || amount !== terms.amount || rest.length) throw new EnvelopeError('The deposit is not the agreed one');
              requireTerms(escrow, terms);
            }),
            transfer: { token, to: contractId, amount: terms.amount },
          },
        };
      case 'approve':
        return { xdr: await this.ask(() => this.api.approve(contractId, client)), expected: call('approve_milestone', exactArgs(0, client)) };
      case 'release':
        return {
          xdr: await this.ask(() => this.api.release(contractId, client)),
          // The second argument is the account Trustless Work collects its fee on; the contract fixes the fee.
          expected: call('release_funds', ([signer, , ...rest]) => {
            if (signer !== client || rest.length) throw new EnvelopeError('The release is not the agreed one');
          }),
        };
      case 'dispute':
        return { xdr: await this.ask(() => this.api.dispute(contractId, client)), expected: call('dispute_escrow', exactArgs(client)) };
    }
  }

  private checkDeploy(args: unknown[], terms: PaymentTerms): void {
    const [signer, wasmHash, , initFn, initArgs] = args;
    const allowed = this.settings.trustlessWork.wasmHashes;
    const code = Buffer.from(wasmHash as Uint8Array).toString('hex');
    if (signer !== terms.client || initFn !== 'initialize_escrow' || !Array.isArray(initArgs) || initArgs.length !== 1) {
      throw new EnvelopeError('The deploy is not the agreed one');
    }
    if (allowed.length && !allowed.includes(code)) throw new EnvelopeError(`The deploy uses unknown contract code ${code}`);
    requireTerms(initArgs[0], terms);
  }

  /** Send a transaction this server built for the payment, now signed by the client. */
  async submit(id: string, signedXdr: string): Promise<Payment> {
    this.requireEnabled();
    const payment = await this.mustGet(id);
    const parsed = attempt(() => parseEnvelope(signedXdr, this.settings.stellar.passphrase));
    if (!parsed) throw new ApiError('unknown_transaction');
    const known = (await this.store.txs(id)).find((tx) => tx.hash === parsed.hash && tx.signer === payment.client);
    if (!known) throw new ApiError('unknown_transaction');
    if (!parsed.tx.signatures.length) throw new ApiError('not_signed');
    if (known.status === 'success') return this.sync(payment);
    // Built twice, a step must not be sent twice: a second deposit would stay locked in the contract.
    const outOfStep = async (current: Payment): Promise<boolean> => {
      if (current.status === CLIENT_STEPS[known.step as ClientStep]) return false;
      if ((await this.chain.rpc().getTransaction(parsed.hash)).status === 'SUCCESS') return true;
      throw wrongState(current);
    };
    // Before taking the payment, so old transactions sent over and over cannot keep the server from delivering.
    const seen = await this.sync(payment);
    if (await outOfStep(seen)) return seen;
    if (this.busy.has(id)) throw new ApiError('busy');
    return this.exclusive(id, async () => {
      const current = await this.sync(seen);
      if (await outOfStep(current)) return current;
      await this.broadcast(parsed.tx, parsed.hash);
      return this.syncPast(current);
    });
  }

  // --- the agent's work --------------------------------------------------------------------------------------

  /** Take the payment for one run. Throws when it is not waiting for the agent. */
  async start(id: string): Promise<Payment> {
    this.requireEnabled();
    const payment = await this.sync(await this.mustGet(id));
    if (payment.status !== 'funded') throw wrongState(payment);
    if (payment.deadline <= this.now()) throw new ApiError('deadline_passed');
    if (!(await this.store.startWork(id))) throw new ApiError('already_started');
    return (await this.store.get(id))!;
  }

  /** Run the agent and deliver, or give the money back when it produced nothing usable. */
  async work(payment: Payment, progress: Progress): Promise<Payment> {
    progress('working', `Running ${payment.handle}`);
    const output = await this.runAgent(payment).catch((error: unknown) => {
      this.logger.error(`${payment.id}: ${payment.handle} failed: ${errorMessage(error)}`);
      return null;
    });
    const accepted = output ? await this.packDelivery(payment, output) : false;
    if (!accepted) {
      progress('returning', `${payment.handle} did not deliver: returning the money`);
      const failed = await this.store.update(payment.id, { work: 'failed' });
      return this.settle(failed.id, 'agent_failed', (balance) => balance).catch((error) => {
        this.logger.error(`${failed.id}: the refund will be retried: ${errorMessage(error)}`);
        return failed;
      });
    }
    progress('recording', `${payment.handle} finished: recording the evidence on Stellar`);
    return this.deliver(payment.id);
  }

  private async runAgent(payment: Payment): Promise<string | null> {
    const options = { contextId: payment.id, skillId: payment.handle };
    if (!STREAMED_AGENTS.has(payment.handle)) return (await this.mcp.sendA2aMessage(payment.task_text, options)).output;
    for await (const event of this.mcp.streamA2aMessage(payment.task_text, options)) {
      // `progress` events are dropped: mcp-meta sends every running job's to every listener, and a client must not
      // read somebody else's work, nor their own before it is delivered.
      if (event.event === 'error') throw new Error(JSON.stringify(event.data));
      if (event.event === 'result') {
        const { artifacts } = (event.data ?? {}) as { artifacts?: { parts?: { text?: unknown }[] }[] };
        const parts = (artifacts ?? []).flatMap((artifact) => artifact.parts ?? []).filter((part) => part.text);
        return parts.length ? parts.map((part) => String(part.text)).join('\n\n') : null;
      }
    }
    return null;
  }

  /** Store the files and the evidence. False when the output does not pass the delivery checks. */
  private async packDelivery(payment: Payment, output: string): Promise<boolean> {
    const files = textDeliverable(payment.task_text, output, ['a2a']);
    const zip = buildDeliverableZip(files);
    const [, tests] = verifyDelivery(buildEvidencePackage(payment.id, payment.handle, payment.task_text, output, ['a2a']));
    const evidence = buildEvidenceDocument({
      network: this.settings.stellar.network,
      escrowContract: payment.contract_id,
      taskId: payment.id,
      handle: payment.handle,
      deliveryKey: payment.service_provider,
      files,
      zip,
      tests,
    });
    if (evidence.verdict !== 'passed') return false;
    await this.store.saveDeliverable(payment.id, zip);
    await this.store.update(payment.id, {
      output,
      evidence_hash: evidenceDocumentHash(evidence),
      evidence_json: canonicalEvidence(evidence),
    });
    return true;
  }

  /** Write the evidence hash on the contract. A delivery that cannot be written now is left for the keeper. */
  async deliver(id: string): Promise<Payment> {
    return this.exclusive(id, async () => {
      let payment = await this.sync(await this.mustGet(id));
      for (let attempt = 1; payment.status === 'funded'; attempt++) {
        await this.writeEvidence(payment).catch(async (error: unknown) => {
          this.logger.warn(`${id}: delivery attempt ${attempt} failed: ${errorMessage(error)}`);
          if (attempt >= DELIVERY_ATTEMPTS) throw error;
          await sleep(2_000 * attempt);
        });
        payment = await this.syncPast(payment);
      }
      return payment;
    });
  }

  private async writeEvidence(payment: Payment): Promise<void> {
    const key = this.providerKey(payment);
    await this.sign(
      payment,
      'deliver',
      key,
      () => this.api.changeStatus(payment.contract_id, key.publicKey(), DELIVERED, payment.evidence_hash),
      'change_milestone_status',
      exactArgs(0, DELIVERED, payment.evidence_hash, key.publicKey()),
    );
  }

  // --- disputes ----------------------------------------------------------------------------------------------

  /**
   * Split what the contract holds: `share` of the balance to the client and the rest to the agent. Opens the
   * dispute with the agent's delivery key when nobody has, because the resolver role cannot open one.
   */
  async settle(
    id: string,
    kind: DisputeKind,
    share: (balance: bigint) => bigint,
    decision: { by: string; note: string } = { by: '', note: '' },
  ): Promise<Payment> {
    return this.exclusive(id, async () => {
      let payment = await this.sync(await this.mustGet(id));
      if (!SETTLES_FROM[kind].includes(payment.status)) return payment;
      if (payment.status === 'disputed' && payment.dispute_kind !== kind) return payment;
      const contractId = payment.contract_id;
      const resolver = this.resolver();
      // Before opening the dispute: one that this server cannot resolve would only stop the client from paying.
      if (resolver?.publicKey() !== payment.resolver) {
        throw new ApiError('not_configured', { cause: `the configured resolver is not the one of ${id}` });
      }
      if (payment.status !== 'disputed') {
        payment = await this.store.update(id, { dispute_kind: kind });
        const key = this.providerKey(payment);
        await this.sign(payment, 'dispute', key, () => this.api.dispute(contractId, key.publicKey()), 'dispute_escrow', exactArgs(key.publicKey()));
        payment = await this.syncPast(payment);
      }
      const { balance } = await this.readContract(contractId);
      const toClient = share(balance);
      if (toClient < 0n || toClient > balance) throw new ApiError('invalid_split', { data: { balance_usdc: formatUsdc(balance) } });
      const split = new Map<string, bigint>();
      for (const [address, amount] of [[payment.client, toClient], [payment.receiver, balance - toClient]] as const) {
        if (amount > 0n) split.set(address, (split.get(address) ?? 0n) + amount);
      }
      await this.store.update(id, { client_amount: toClient.toString(), resolved_by: decision.by, resolution_note: decision.note });
      await this.sign(
        payment,
        'resolve',
        resolver,
        () => this.api.resolve(contractId, resolver.publicKey(), split),
        'resolve_dispute',
        ([signer, , distributions, ...rest]) => {
          const got = Object.entries((distributions ?? {}) as Record<string, unknown>);
          if (signer !== resolver.publicKey() || rest.length || got.length !== split.size || got.some(([to, amount]) => split.get(to) !== amount)) {
            throw new EnvelopeError('The split is not the decided one');
          }
        },
      );
      return this.syncPast(payment);
    });
  }

  /** A person's decision on a dispute the client opened. */
  async decide(id: string, toClient: bigint, decision: { by: string; note: string }): Promise<Payment> {
    this.requireEnabled();
    const payment = await this.sync(await this.mustGet(id));
    if (payment.status !== 'disputed' || payment.dispute_kind !== 'quality') throw wrongState(payment);
    return this.settle(id, 'quality', () => toClient, decision);
  }

  /** What the keeper does with one payment: everything that has to happen with nobody looking. */
  async advance(row: Payment, approvedToRun: (wallet: string) => Promise<boolean>): Promise<string | null> {
    const { id } = row;
    if (this.busy.has(id)) return null;
    // The keeper read its list at the start of the cycle, and the payment may have moved since.
    const payment = await this.sync(await this.mustGet(id));
    const now = this.now();
    const all = (balance: bigint) => balance;
    if (this.busy.has(id)) return null;
    switch (payment.status) {
      case 'funded': {
        if (payment.work === 'failed') return this.done('refunded', this.settle(id, 'agent_failed', all));
        if (now >= payment.deadline) return this.done('refunded', this.settle(id, 'deadline', all));
        if (payment.evidence_hash) return this.done('delivered', this.deliver(id));
        const forgotten = payment.work === 'waiting' && now - payment.funded_at >= START_GRACE_SECONDS;
        if (!forgotten || !(await approvedToRun(payment.client))) return null;
        const started = await this.start(id);
        // Not awaited: an agent can take minutes and the other payments should not wait for it.
        this.work(started, () => undefined).catch((error) => this.logger.error(`${id}: ${errorMessage(error)}`));
        return 'started';
      }
      case 'delivered':
      case 'approved': {
        const over = payment.delivered_at > 0 && now >= payment.delivered_at + payment.review_seconds;
        if (!this.settings.trustlessWork.releaseAfterReview || !over) return null;
        return this.done('paid', this.settle(id, 'review_elapsed', () => 0n));
      }
      case 'disputed': {
        if (payment.dispute_kind === 'quality') return null;
        // The kind is written before the dispute is sent. If the client's dispute got there first, it is theirs.
        if (!(await this.disputedByServer(payment))) {
          await this.store.update(id, { dispute_kind: 'quality' });
          return null;
        }
        const toAgent = payment.dispute_kind === 'review_elapsed';
        return this.done(toAgent ? 'paid' : 'refunded', this.settle(id, payment.dispute_kind as DisputeKind, toAgent ? () => 0n : all));
      }
      default:
        return null;
    }
  }

  private async done(outcome: string, action: Promise<Payment>): Promise<string> {
    await action;
    return outcome;
  }

  private async disputedByServer(payment: Payment): Promise<boolean> {
    const mine = (await this.store.txs(payment.id)).filter((tx) => tx.step === 'dispute' && tx.signer === payment.service_provider);
    for (const tx of mine) {
      if (tx.status === 'success') return true;
      if (tx.status === 'built' && (await this.chain.rpc().getTransaction(tx.hash)).status === 'SUCCESS') return true;
    }
    return false;
  }

  // --- the ledger --------------------------------------------------------------------------------------------

  /** Bring a row up to date with its contract. The contract must hold the agreed terms. */
  async sync(payment: Payment): Promise<Payment> {
    const contractId = payment.contract_id || (await this.deployedContract(payment.id));
    if (!contractId) return payment;
    if (!payment.contract_id) await this.requireKnownCode(contractId);
    const { escrow, balance } = await this.readContract(contractId);
    const wrong = termsMismatch(escrow, paymentTerms(payment, this.settings.trustlessWork.usdcContract));
    if (wrong) throw new ApiError('terms_changed', { data: { contract_id: contractId, different: wrong } });
    const now = this.now();
    const status = chainStatus(escrow, balance);
    const patch: PaymentPatch = { contract_id: contractId, status, checked_at: now };
    if (status !== 'deployed' && !payment.funded_at) {
      patch.funded_at = now;
      patch.deadline = now + payment.delivery_seconds;
    }
    if (isDelivered(escrow) && !payment.delivered_at) {
      patch.delivered_at = now;
      patch.work = 'delivered';
    }
    if (status === 'disputed') {
      if (!payment.disputed_at) patch.disputed_at = now;
      if (!payment.dispute_kind) patch.dispute_kind = 'quality';
    }
    if (CLOSED_STATUSES.has(status) && !payment.closed_at) patch.closed_at = now;
    return this.store.update(payment.id, patch);
  }

  /** After a confirmed transaction: read again until the RPC node has caught up with it. */
  private async syncPast(payment: Payment): Promise<Payment> {
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= CATCH_UP_ATTEMPTS;
      const current = await this.sync(payment).catch((error: unknown) => {
        if (last || error instanceof ApiError) throw error;
        return payment;
      });
      if (last || current.status !== payment.status) return current;
      await sleep(1_500);
    }
  }

  async readContract(contractId: string): Promise<{ escrow: EscrowRecord; balance: bigint }> {
    const [value, balance] = await Promise.all([this.read(contractId, 'get_escrow'), this.usdcBalance(contractId)]);
    return { escrow: value as EscrowRecord, balance: balance ?? 0n };
  }

  /** USDC of an account or a contract, or null when the account cannot hold any (no trustline). */
  usdcBalance(address: string): Promise<bigint | null> {
    return tokenBalance(this.chain.rpc(), this.settings.stellar.passphrase, this.settings.trustlessWork.usdcContract, address);
  }

  private async read(contractId: string, fn: string): Promise<unknown> {
    const value = await simulateRead(
      this.chain.rpc(),
      this.settings.stellar.passphrase,
      new Account(this.settings.trustlessWork.usdcIssuer, '0'),
      contractId,
      fn,
      [],
    );
    return value ? (scValToNative(value) as unknown) : null;
  }

  /** The contract a confirmed deploy created: what the transaction returned, not what an API says. */
  private async deployedContract(id: string): Promise<string | null> {
    for (const tx of await this.store.txs(id)) {
      if (tx.step !== 'deploy' || tx.status === 'failed') continue;
      const result = await this.chain.rpc().getTransaction(tx.hash);
      if (result.status !== 'SUCCESS') continue;
      const { returnValue } = result as rpc.Api.GetSuccessfulTransactionResponse;
      const created = returnValue ? (scValToNative(returnValue) as unknown) : null;
      if (Array.isArray(created) && typeof created[0] === 'string') return created[0];
    }
    return null;
  }

  /**
   * The new contract really runs Trustless Work's code. The deploy only says which code it asks for: a contract
   * that is not theirs could ignore it, echo the agreed terms, and keep the deposit.
   */
  private async requireKnownCode(contractId: string): Promise<void> {
    const allowed = this.settings.trustlessWork.wasmHashes;
    if (!allowed.length) return;
    const { entries } = await this.chain.rpc().getLedgerEntries(new Contract(contractId).getFootprint());
    const data = entries[0]?.val;
    // The node may be a ledger behind the deploy: not a refusal, so it is read again.
    if (data?.type !== 'contractData') throw new Error(`The contract ${contractId} is not on the ledger yet`);
    const { val } = data.contractData;
    const executable = val.type === 'scvContractInstance' ? val.instance.executable : null;
    const code = executable?.type === 'contractExecutableWasm' ? Buffer.from(executable.wasmHash.value).toString('hex') : 'none';
    if (!allowed.includes(code)) {
      this.logger.error(`The contract ${contractId} runs unknown code ${code}`);
      throw new ApiError('terms_changed', { data: { contract_id: contractId, different: 'code' } });
    }
  }

  // --- signing and sending -----------------------------------------------------------------------------------

  private check(xdr: string, expected: ExpectedCall): Promise<{ tx: Transaction; hash: string }> {
    const check = async () => checkEnvelope(xdr, this.settings.stellar.passphrase, expected);
    return check().catch((error: unknown) => {
      if (!(error instanceof EnvelopeError)) throw error;
      this.logger.error(`Refused a transaction from Trustless Work (${expected.fn}): ${error.message}`);
      throw new ApiError('unexpected_transaction', { data: { reason: error.message } });
    });
  }

  /** Ask for a transaction, check it, sign it with a key of this server and send it. */
  private async sign(
    payment: Payment,
    step: PaymentStep,
    signer: Keypair,
    build: () => Promise<string>,
    fn: string,
    checkArgs: ExpectedCall['checkArgs'],
  ): Promise<void> {
    const xdr = await this.ask(build);
    const { tx, hash } = await this.check(xdr, { source: signer.publicKey(), contractId: payment.contract_id, fn, checkArgs });
    tx.sign(signer);
    await this.store.addTx({ hash, payment_id: payment.id, step, signer: signer.publicKey(), created_at: nowSeconds() });
    await this.broadcast(tx, hash);
  }

  /** Send through Trustless Work, so its index stays current, and wait for the ledger's own answer. */
  private async broadcast(tx: Transaction, hash: string): Promise<void> {
    const refused = await this.api.send(tx.toXDR()).then(
      () => null,
      (error: unknown) => errorMessage(error),
    );
    const result = await waitForTxConfirmation(this.chain.rpc(), hash, refused ? this.confirmation.refused : this.confirmation.sent);
    if (result.status === 'SUCCESS') return this.store.markTx(hash, 'success');
    if (result.status === 'FAILED') {
      await this.store.markTx(hash, 'failed');
      throw new ApiError('transaction_failed', { data: { hash, reason: refused ?? result.error } });
    }
    if (refused) throw new ApiError('transaction_refused', { data: { hash, reason: refused } });
    throw new ApiError('unconfirmed', { data: { hash } });
  }

  private async ask(build: () => Promise<string>, attempt = 1): Promise<string> {
    const answer = await build().catch((error: unknown) => {
      if (error instanceof TrustlessWorkError) return error;
      throw error;
    });
    if (typeof answer === 'string') return answer;
    // Their node may be a ledger behind the transaction we just confirmed.
    if (answer.status >= 500 && attempt < BUILD_ATTEMPTS) {
      await sleep(2_000);
      return this.ask(build, attempt + 1);
    }
    if (answer.status === 429) throw new ApiError('provider_busy', { cause: answer });
    this.logger.warn(`Trustless Work ${answer.status}: ${answer.message}`);
    throw new ApiError('provider_error', { data: { reason: answer.message } });
  }

  private providerKey(payment: Payment): Keypair {
    const key = deliveryKeys().get(payment.handle);
    if (key?.publicKey() !== payment.service_provider) {
      throw new DeliveryKeyMissing(`The delivery key of '${payment.handle}' in payment ${payment.id} is not configured`);
    }
    return key;
  }

  /** Run `action` once nothing else is being sent for this payment. */
  private async exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    while (this.busy.has(id)) await this.busy.get(id);
    const running = action();
    // Waiting for a turn must not fail because the one before did.
    this.busy.set(id, running.catch(() => undefined));
    return running.finally(() => this.busy.delete(id));
  }

  private async mustGet(id: string): Promise<Payment> {
    const payment = await this.store.get(id);
    if (!payment) throw new ApiError('payment_not_found');
    return payment;
  }

  private now(): number {
    return Math.trunc(nowSeconds());
  }
}

/** The escrow inside a deploy or a deposit: agreed terms, and nothing delivered, approved or closed yet. */
function requireTerms(value: unknown, terms: PaymentTerms): void {
  const escrow = (value ?? {}) as EscrowRecord;
  const wrong = termsMismatch(escrow, terms);
  if (wrong) throw new EnvelopeError(`The contract would hold a different ${wrong}`);
  if (Object.values(escrow.flags ?? {}).some(Boolean) || escrow.milestones.some((milestone) => milestone.approved)) {
    throw new EnvelopeError('The contract would start already approved or closed');
  }
  // The contract takes both at creation. Without them here, a later delivery was written by the delivery key.
  if (escrow.milestones.some((milestone) => milestone.evidence || milestone.status === DELIVERED)) {
    throw new EnvelopeError('The contract would start with a delivery nobody made');
  }
}
