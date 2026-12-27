import { Inject, Injectable } from '@nestjs/common';
import { ApiError, attempt, type ErrorCode, messageOf, parseJson } from '@brujula/http';
import { Asset } from '@stellar/stellar-sdk';
import { fixed7, pyB64decode, pyFloatStr, pyJsonDumps, pyRound, sleep } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';
import { TaskStore } from '@/marketplace/store/task-store';
import { waitForTxConfirmation } from '@/marketplace/stellar/soroban';
import { PaymentTransactionError, type VerifiedTransfer, verifyPaymentTransaction } from '@/marketplace/x402/payment-transaction';

/**
 * The x402 payment gate. Port of `research_agent.x402_middleware`.
 *
 * A PAYMENT-SIGNATURE that carries `transaction` (a signed USDC transfer, the "exact" scheme) is verified here,
 * from the signed bytes only (`verifyPaymentTransaction`), then sent to the network by this server; the
 * facilitator is not consulted. A PAYMENT-SIGNATURE that only names `txHash` (a payment already on chain) keeps
 * the original path below.
 *
 * No `PAYMENT-SIGNATURE` → 402 with `PAYMENT-REQUIRED` (base64 JSON quote).
 * With one: verify through the facilitator; if it is unreachable, fall back
 * to reading the transaction on Horizon (retried once after 3 s). Every fact
 * used is read from Horizon, never from the caller's header. A verified
 * payment's nonce is claimed once (403 on replay).
 */
export interface Estimate {
  estimated_cost: string;
  rate_breakdown?: unknown[];
}

/** What a paid call costs. The names are the ones of the x402 protocol. */
export interface Quote {
  /** The least to pay, in USDC. */
  price: string;
  estimated_cost?: string;
  budget_ceiling?: string;
  rate_breakdown?: unknown[];
  network: string;
  payTo: string;
  token: string | null;
  facilitatorUrl: string;
}

export interface VerificationResult {
  success?: boolean;
  txHash?: string;
  nonce?: string;
  wallet_address?: string;
  amount_paid?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface PaymentContext {
  escrowTaskId: string;
  /** The payer the verification reported (the account the funds came from), or "". */
  walletAddress: string;
  /** The wallet signed in, or "". */
  callerWallet: string;
  txHash: string;
  paymentResponse: string;
}

/** A verified payment, before its nonce is claimed: what `GateOptions.beforeClaim` checks. */
export interface VerifiedPayment {
  escrowTaskId: string;
  walletAddress: string;
  callerWallet: string;
  txHash: string;
  /** The amount the caller was quoted (the budget ceiling when an estimator ran), in USDC. */
  quotedMinimum: string;
}

export interface GateOptions {
  /**
   * The authenticated wallet of the caller. When set, a payment whose payer
   * is a different wallet is refused before its nonce is claimed, so a copied
   * PAYMENT-SIGNATURE can neither be used nor burnt by someone else.
   */
  callerWallet?: string | null;
  /** Extra checks on a verified payment, run before its nonce is claimed. Throw `ApiError` to refuse. */
  beforeClaim?: (payment: VerifiedPayment) => Promise<void>;
}

interface HorizonOperation {
  type?: string;
  to?: string;
  from?: string;
  asset_code?: string;
  asset_issuer?: string;
  amount?: string;
  asset_balance_changes?: {
    type?: string;
    to?: string;
    from?: string;
    asset_code?: string;
    asset_issuer?: string;
    amount?: string;
  }[];
}

/** The token a payment must move: the Stellar Asset Contract id, on the network of `passphrase`. */
export interface ExpectedToken {
  contractId: string;
  passphrase: string;
}

/**
 * Whether code + issuer is exactly the expected token. A code alone proves nothing: anyone can issue an asset
 * named USDC. The Stellar Asset Contract id is derived from code, issuer and network, so it pins all three.
 */
function isToken(code: string | undefined, issuer: string | undefined, token: ExpectedToken): boolean {
  if (!code || !issuer) return false;
  return attempt(() => new Asset(code, issuer).contractId(token.passphrase)) === token.contractId;
}

/** A decimal USDC string (as quoted) in base units, rounded up so a payment never covers less than the quote. */
export function quoteToUnits(text: string): bigint {
  const trimmed = text.trim();
  const plain = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (plain) {
    const digits = plain[2] ?? '';
    const units = BigInt(plain[1]!) * 10_000_000n + BigInt(digits.slice(0, 7).padEnd(7, '0'));
    return /[1-9]/.test(digits.slice(7)) ? units + 1n : units;
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) throw new Error(`invalid quote ${text}`);
  return BigInt(Math.ceil(value * 10_000_000));
}

/** Python `float(x)` for a Horizon amount string; null when it would raise. */
function pyFloat(value: unknown): number | null {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || Number.isNaN(Number(text))) return null;
  return Number(text);
}

/** Python `dict.get(key, default)`: the default only when the key is absent (an explicit null stays null). */
function pyGet(record: object, key: string, fallback: unknown): unknown {
  return key in record ? (record as Record<string, unknown>)[key] : fallback;
}

/** A settled transfer to `payTo` inside one operation, or null. */
export function transferToRecipient(
  op: HorizonOperation,
  payTo: string,
  expectedAmount: number,
  expectedAsset: string,
  expectedToken?: ExpectedToken,
): { amount: number; payer: string } | null {
  for (const change of op.asset_balance_changes ?? []) {
    if (change.type !== 'transfer') continue;
    if (change.to !== payTo) continue;
    if (expectedAsset && change.asset_code !== expectedAsset) continue;
    if (expectedToken && !isToken(change.asset_code, change.asset_issuer, expectedToken)) continue;
    const moved = pyFloat(pyGet(change, 'amount', '0'));
    if (moved === null) continue;
    if (moved < expectedAmount) continue;
    return { amount: moved, payer: change.from ?? '' };
  }
  if (op.type === 'payment' && op.to === payTo) {
    const tokenMatches = !expectedToken || isToken(op.asset_code, op.asset_issuer, expectedToken);
    if (tokenMatches && (!expectedAsset || op.asset_code === expectedAsset)) {
      const moved = pyFloat(pyGet(op, 'amount', '0'));
      if (moved === null) return null;
      if (moved >= expectedAmount) return { amount: moved, payer: op.from ?? '' };
    }
  }
  return null;
}

@Injectable()
export class X402Service {
  constructor(
    private readonly chain: StellarChain,
    private readonly store: TaskStore,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  get enabled(): boolean {
    return this.settings.x402.enabled;
  }

  /** The configured USDC contract, which a payment found on Horizon must have moved (not just any "USDC"). */
  private expectedToken(): ExpectedToken | undefined {
    const contractId = this.settings.x402.usdcAddress;
    return contractId ? { contractId, passphrase: this.settings.stellar.passphrase } : undefined;
  }

  /** The facilitator's `/verify`. Throws on network errors and non-2xx answers. */
  async callFacilitatorVerify(paymentSignature: string, paymentRequired: string): Promise<VerificationResult> {
    const resp = await fetchWithTimeout(
      this.chain.fetch,
      `${this.settings.x402.facilitatorUrl}/verify`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentSignature, paymentRequired }),
      },
      5,
    );
    if (resp.status < 200 || resp.status >= 300) throw new Error(`facilitator answered ${resp.status}`);
    const data: unknown = await resp.json();
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as VerificationResult) : {};
  }

  /**
   * Verify a payment transaction on Horizon; fail-closed. The payer returned
   * for auth binding is the account the funds came from, which is not always
   * the transaction's source.
   */
  async verifyTxOnHorizon(
    txHash: string,
    payTo: string,
    expectedAmount: string,
    expectedAsset = 'USDC',
  ): Promise<VerificationResult> {
    const horizon = this.settings.stellar.horizonUrl;
    const resp = await fetchWithTimeout(this.chain.fetch, `${horizon}/transactions/${txHash}`, {}, 10);
    if (resp.status !== 200) return { success: false };
    const data = (await resp.json()) as { successful?: boolean; source_account?: string };
    if (!data.successful) return { success: false };

    const opsResp = await fetchWithTimeout(this.chain.fetch, `${horizon}/transactions/${txHash}/operations`, {}, 10);
    if (opsResp.status !== 200) return { success: false };
    const opsData = (await opsResp.json()) as { _embedded?: { records?: HorizonOperation[] } };
    const records = opsData._embedded?.records ?? [];

    const required = pyFloat(expectedAmount);
    if (required === null) return { success: false, reason: 'bad_expected_amount' };

    for (const op of records) {
      const transfer = transferToRecipient(op, payTo, required, expectedAsset, this.expectedToken());
      if (!transfer) continue;
      return {
        success: true,
        txHash,
        nonce: txHash,
        wallet_address: transfer.payer || data.source_account || '',
        amount_paid: fixed7(transfer.amount),
      };
    }
    return { success: false, reason: 'no_matching_transfer' };
  }

  /** The quote advertised in `PAYMENT-REQUIRED`. Estimator failures fall back to the flat price. */
  async quote(priceUsdc: string, payTo: string, estimate: (() => Promise<Estimate>) | null): Promise<Quote> {
    const { network, usdcAddress, facilitatorUrl, budgetMargin } = this.settings.x402;
    const estimated = await estimate?.().catch(() => null);
    const cost = typeof estimated?.estimated_cost === 'string' ? Number(estimated.estimated_cost) : Number.NaN;
    if (!estimated || Number.isNaN(cost)) return { price: priceUsdc, network, payTo, token: usdcAddress, facilitatorUrl };
    const ceiling = pyFloatStr(pyRound(cost * budgetMargin, 7));
    return {
      price: ceiling,
      estimated_cost: estimated.estimated_cost,
      budget_ceiling: ceiling,
      rate_breakdown: estimated.rate_breakdown ?? [],
      network,
      payTo,
      token: usdcAddress,
      facilitatorUrl,
    };
  }

  /** Run the gate. Returns null when x402 is off, otherwise the payment; refuses with `ApiError`. */
  async gate(
    paymentSignature: string | undefined,
    priceUsdc: string,
    payTo: string,
    estimate: (() => Promise<Estimate>) | null,
    options: GateOptions = {},
  ): Promise<PaymentContext | null> {
    if (!this.enabled) return null;
    const quote = await this.quote(priceUsdc, payTo, estimate);
    const ask: Ask = { quote, payTo, minimum: quote.price, header: Buffer.from(pyJsonDumps(quote), 'utf8').toString('base64') };
    if (!paymentSignature) throw unpaid('payment_required', ask);

    const bytes = attempt(() => pyB64decode(paymentSignature));
    if (!bytes) throw new ApiError('payment_malformed');
    const parsed = parseJson(bytes.toString('utf8'));
    const sent = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    if (sent && typeof sent.transaction === 'string' && sent.transaction) return this.settleSignedTransfer(sent, ask, options);

    const result =
      (await this.callFacilitatorVerify(paymentSignature, ask.header).catch(() => null)) ??
      (await this.verifyNamedTransaction(String(sent?.txHash ?? ''), ask));
    if (!result) throw new ApiError('payment_unverified');
    if (!result.success) throw unpaid('payment_rejected', ask);

    const payer = String(result.wallet_address ?? '');
    const callerWallet = options.callerWallet ?? '';
    if (callerWallet && !payer) throw new ApiError('payer_unknown');
    if (callerWallet && payer !== callerWallet) throw new ApiError('payer_mismatch');
    const payment = {
      escrowTaskId: String(sent?.task_id ?? ''),
      walletAddress: payer,
      callerWallet,
      txHash: String(result.txHash ?? ''),
    };
    await options.beforeClaim?.({ ...payment, quotedMinimum: ask.minimum });
    if (result.nonce) await this.claim(String(result.nonce));
    return { ...payment, paymentResponse: receipt(payment.txHash) };
  }

  /** A payment that only names its transaction, read from Horizon; once more after 3 s if it is not there yet. */
  private async verifyNamedTransaction(txHash: string, { payTo, minimum }: Ask): Promise<VerificationResult | null> {
    if (!txHash) return null;
    const first = await this.verifyTxOnHorizon(txHash, payTo, minimum).catch(() => null);
    if (!first || first.success) return first;
    await sleep(3000);
    return this.verifyTxOnHorizon(txHash, payTo, minimum).catch(() => first);
  }

  /** A payment works once. Its claim is kept for good, longer than the sign-in nonces (see `TaskStore.cleanupNonces`). */
  private async claim(nonce: string): Promise<void> {
    if (!(await this.store.claimNonce(`x402-payment:${nonce}`))) throw new ApiError('payment_replayed');
  }

  /**
   * The "exact" scheme: verify the signed transfer from its bytes, bind it to the caller, claim its hash once,
   * then send it and wait for the ledger.
   */
  private async settleSignedTransfer(sent: Record<string, unknown>, ask: Ask, options: GateOptions): Promise<PaymentContext> {
    const verified = await this.verifySignedTransfer(String(sent.transaction), ask);
    const callerWallet = options.callerWallet ?? '';
    if (callerWallet && verified.payer !== callerWallet) throw new ApiError('payer_mismatch');
    const payment = { escrowTaskId: String(sent.task_id ?? ''), walletAddress: verified.payer, callerWallet, txHash: verified.hash };
    await options.beforeClaim?.({ ...payment, quotedMinimum: ask.minimum });
    await this.claim(verified.hash);
    await this.send(verified).catch((error: unknown) => {
      throw unpaid('payment_failed_on_chain', ask, messageOf(error));
    });
    return { ...payment, paymentResponse: receipt(verified.hash) };
  }

  private async verifySignedTransfer(transaction: string, ask: Ask): Promise<VerifiedTransfer> {
    const token = this.settings.x402.usdcAddress;
    if (!token) throw new ApiError('not_configured');
    const currentLedger = await this.chain.rpc().getLatestLedger().then(({ sequence }) => sequence, () => undefined);
    const expected = {
      passphrase: this.settings.stellar.passphrase,
      token,
      payTo: ask.payTo,
      minAmount: quoteToUnits(ask.minimum),
      currentLedger,
    };
    const verify = async () => verifyPaymentTransaction(transaction, expected);
    return verify().catch((error: unknown) => {
      throw error instanceof PaymentTransactionError ? unpaid('payment_rejected', ask, error.message) : error;
    });
  }

  private async send({ tx }: VerifiedTransfer): Promise<void> {
    const server = this.chain.rpc();
    const sent = await server.sendTransaction(tx);
    if (sent.status === 'ERROR') throw new Error('rejected by the network');
    const confirmation = await waitForTxConfirmation(server, sent.hash, 30, 1);
    if (confirmation.status !== 'SUCCESS') throw new Error(confirmation.error ?? confirmation.status);
  }
}

/** What the caller is asked to pay. */
interface Ask {
  quote: Quote;
  payTo: string;
  /** The least a payment has to move, in USDC. */
  minimum: string;
  /** The quote as the `PAYMENT-REQUIRED` header carries it. */
  header: string;
}

/** A refusal that comes with the quote, so whoever calls can pay and try again. */
function unpaid(code: ErrorCode, { quote, header }: Ask, reason?: string): ApiError {
  return new ApiError(code, { data: { quote, ...(reason ? { reason } : {}) }, headers: { 'PAYMENT-REQUIRED': header } });
}

function receipt(txHash: string): string {
  return Buffer.from(pyJsonDumps({ success: true, txHash }), 'utf8').toString('base64');
}
