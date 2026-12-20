import { Inject, Injectable } from '@nestjs/common';
import { Asset } from '@stellar/stellar-sdk';
import { fixed7, pyB64decode, pyJsonDumps, sleep } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { HttpError } from '@/marketplace/http/errors';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';
import { TaskStore } from '@/marketplace/store/task-store';
import { pyFloatStr, pyRound } from '@/marketplace/common/py';
import { waitForTxConfirmation } from '@/marketplace/stellar/soroban';
import { PaymentTransactionError, verifyPaymentTransaction } from '@/marketplace/x402/payment-transaction';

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
  /** The wallet that authenticated the request (Bearer session or X-Wallet-Auth), or "". */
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
  /** Extra checks on a verified payment, run before its nonce is claimed. Throw `HttpError` to refuse. */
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
  try {
    return new Asset(code, issuer).contractId(token.passphrase) === token.contractId;
  } catch {
    return false;
  }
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
  async buildPaymentRequired(
    priceUsdc: string,
    payTo: string,
    estimate: (() => Promise<Estimate>) | null,
  ): Promise<Record<string, unknown>> {
    const flat = {
      price: priceUsdc,
      network: this.settings.x402.network,
      payTo,
      token: this.settings.x402.usdcAddress,
      facilitatorUrl: this.settings.x402.facilitatorUrl,
    };
    if (!estimate) return flat;
    try {
      const est = await estimate();
      const estCost = Number(est.estimated_cost);
      if (typeof est.estimated_cost !== 'string' || Number.isNaN(estCost)) throw new Error('bad estimate');
      const ceiling = pyFloatStr(pyRound(estCost * this.settings.x402.budgetMargin, 7));
      return {
        price: ceiling,
        estimated_cost: est.estimated_cost,
        budget_ceiling: ceiling,
        rate_breakdown: est.rate_breakdown ?? [],
        network: this.settings.x402.network,
        payTo,
        token: this.settings.x402.usdcAddress,
        facilitatorUrl: this.settings.x402.facilitatorUrl,
      };
    } catch {
      return flat;
    }
  }

  /**
   * Run the gate. Returns null when x402 is disabled, otherwise the payment
   * context; throws `HttpError` for 400/402/403/502.
   */
  async gate(
    paymentSignature: string | undefined,
    priceUsdc: string,
    payTo: string,
    estimate: (() => Promise<Estimate>) | null,
    options: GateOptions = {},
  ): Promise<PaymentContext | null> {
    if (!this.enabled) return null;

    const payload = await this.buildPaymentRequired(priceUsdc, payTo, estimate);
    const paymentRequiredB64 = Buffer.from(pyJsonDumps(payload), 'utf8').toString('base64');
    const quotedMinimum = String(payload.budget_ceiling ?? payload.price ?? priceUsdc);

    if (!paymentSignature) {
      throw new HttpError(402, 'Payment Required', { 'PAYMENT-REQUIRED': paymentRequiredB64 });
    }
    let sigBytes: Buffer;
    try {
      sigBytes = pyB64decode(paymentSignature);
    } catch {
      throw new HttpError(400, 'Malformed PAYMENT-SIGNATURE header');
    }
    const sigData = (() => {
      try {
        const parsed: unknown = JSON.parse(sigBytes.toString('utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    })();

    if (sigData && typeof sigData.transaction === 'string' && sigData.transaction) {
      return this.settleSignedTransfer(sigData, payTo, quotedMinimum, paymentRequiredB64, options);
    }

    let result: VerificationResult | null = null;
    try {
      result = await this.callFacilitatorVerify(paymentSignature, paymentRequiredB64);
    } catch {
      try {
        const txHash = sigData ? String(sigData.txHash ?? '') : '';
        if (sigData && txHash) {
          result = await this.verifyTxOnHorizon(txHash, payTo, quotedMinimum);
          if (result && !result.success) {
            await sleep(3000);
            result = await this.verifyTxOnHorizon(txHash, payTo, quotedMinimum);
          }
        }
      } catch {
        // Horizon unreachable too: `result` keeps whatever it had.
      }
    }

    if (result === null) {
      throw new HttpError(502, 'Payment verification failed — facilitator and Horizon both unreachable');
    }
    if (!result.success) {
      throw new HttpError(402, 'Payment rejected', { 'PAYMENT-REQUIRED': paymentRequiredB64 });
    }
    const payer = String(result.wallet_address ?? '');
    const callerWallet = options.callerWallet ?? '';
    if (callerWallet && !payer) throw new HttpError(403, 'Payment verification did not identify the paying wallet');
    if (callerWallet && payer !== callerWallet) {
      throw new HttpError(403, 'Payment was made by a different wallet than the authenticated one');
    }
    const escrowTaskId = sigData ? String(sigData.task_id ?? '') : '';
    await options.beforeClaim?.({
      escrowTaskId,
      walletAddress: payer,
      callerWallet,
      txHash: String(result.txHash ?? ''),
      quotedMinimum,
    });
    // Payment nonces are kept for good (the 5-minute cleanup skips this
    // prefix): the original pruned them with the challenge nonces, so the
    // same transaction verified again once it was five minutes old.
    const nonce = result.nonce;
    if (nonce && !(await this.store.claimNonce(`x402-payment:${String(nonce)}`))) {
      throw new HttpError(403, 'Replay detected');
    }
    const paymentResponse = Buffer.from(
      pyJsonDumps({ success: true, txHash: result.txHash ?? '' }),
      'utf8',
    ).toString('base64');
    return {
      escrowTaskId,
      walletAddress: payer,
      callerWallet,
      txHash: String(result.txHash ?? ''),
      paymentResponse,
    };
  }

  /**
   * The "exact" scheme: verify the signed transfer from its bytes, bind it to the caller, claim its hash once,
   * then send it and wait for the ledger. Throws `HttpError` (402 for a payment that does not pay the quote or
   * fails on chain, 403 for someone else's payment or a replay).
   */
  private async settleSignedTransfer(
    sigData: Record<string, unknown>,
    payTo: string,
    quotedMinimum: string,
    paymentRequiredB64: string,
    options: GateOptions,
  ): Promise<PaymentContext> {
    const token = this.settings.x402.usdcAddress;
    if (!token) throw new HttpError(503, 'X402_USDC_ADDRESS is not configured');
    const server = this.chain.rpc();
    let currentLedger: number | undefined;
    try {
      currentLedger = (await server.getLatestLedger()).sequence;
    } catch {
      currentLedger = undefined;
    }
    let verified;
    try {
      verified = verifyPaymentTransaction(String(sigData.transaction), {
        passphrase: this.settings.stellar.passphrase,
        token,
        payTo,
        minAmount: quoteToUnits(quotedMinimum),
        currentLedger,
      });
    } catch (error) {
      if (error instanceof PaymentTransactionError) {
        throw new HttpError(402, `Payment rejected: ${error.message}`, { 'PAYMENT-REQUIRED': paymentRequiredB64 });
      }
      throw error;
    }
    const callerWallet = options.callerWallet ?? '';
    if (callerWallet && verified.payer !== callerWallet) {
      throw new HttpError(403, 'Payment was made by a different wallet than the authenticated one');
    }
    const escrowTaskId = String(sigData.task_id ?? '');
    await options.beforeClaim?.({
      escrowTaskId,
      walletAddress: verified.payer,
      callerWallet,
      txHash: verified.hash,
      quotedMinimum,
    });
    if (!(await this.store.claimNonce(`x402-payment:${verified.hash}`))) throw new HttpError(403, 'Replay detected');
    try {
      const sent = await server.sendTransaction(verified.tx);
      if (sent.status === 'ERROR') throw new Error('rejected by the network');
      const confirmation = await waitForTxConfirmation(server, sent.hash, 30, 1);
      if (confirmation.status !== 'SUCCESS') throw new Error(confirmation.error ?? confirmation.status);
    } catch (error) {
      throw new HttpError(402, `Payment transaction failed on chain: ${(error as Error).message}`, {
        'PAYMENT-REQUIRED': paymentRequiredB64,
      });
    }
    const paymentResponse = Buffer.from(pyJsonDumps({ success: true, txHash: verified.hash }), 'utf8').toString('base64');
    return { escrowTaskId, walletAddress: verified.payer, callerWallet, txHash: verified.hash, paymentResponse };
  }
}
