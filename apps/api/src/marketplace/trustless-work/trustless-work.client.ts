import { Inject, Injectable } from '@nestjs/common';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { formatUsdc } from '@/marketplace/common/usdc';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';
import type { PaymentTerms } from '@/marketplace/trustless-work/escrow-state';

/** An answer from Trustless Work that is not a success. Status 0: it could not be reached. */
export class TrustlessWorkError extends Error {
  override name = 'TrustlessWorkError';

  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const BUILD_TIMEOUT_SECONDS = 30;
/** Sending waits for the ledger on their side. */
const SEND_TIMEOUT_SECONDS = 60;
const MILESTONE = '0';

/** Their amounts are JSON numbers in USDC. */
const usdcNumber = (units: bigint): number => Number(formatUsdc(units));

/**
 * Trustless Work's REST API, V1, single-release contracts. Every write answers with an unsigned transaction;
 * `send` submits the signed one. The key stays on this server: browsers never see it.
 */
@Injectable()
export class TrustlessWorkClient {
  constructor(
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  configured(): boolean {
    return Boolean(process.env.TRUSTLESS_WORK_API_KEY?.trim());
  }

  deploy(terms: PaymentTerms, text: { title: string; description: string; milestone: string }): Promise<string> {
    return this.build('/deployer/single-release', {
      signer: terms.client,
      engagementId: terms.id,
      title: text.title,
      description: text.description,
      roles: {
        approver: terms.client,
        serviceProvider: terms.service_provider,
        platformAddress: terms.platform,
        releaseSigner: terms.client,
        disputeResolver: terms.resolver,
        receiver: terms.receiver,
      },
      amount: usdcNumber(terms.amount),
      platformFee: 0,
      milestones: [{ description: text.milestone }],
      // The V1 API takes the issuer (G...) and finds the token contract, which is what the escrow stores.
      trustline: { address: this.settings.trustlessWork.usdcIssuer, symbol: 'USDC' },
    });
  }

  fund(contractId: string, signer: string, amount: bigint): Promise<string> {
    return this.build('/escrow/single-release/fund-escrow', { contractId, signer, amount: usdcNumber(amount) });
  }

  approve(contractId: string, approver: string): Promise<string> {
    return this.build('/escrow/single-release/approve-milestone', { contractId, milestoneIndex: MILESTONE, approver });
  }

  release(contractId: string, releaseSigner: string): Promise<string> {
    return this.build('/escrow/single-release/release-funds', { contractId, releaseSigner });
  }

  changeStatus(contractId: string, serviceProvider: string, newStatus: string, newEvidence: string): Promise<string> {
    return this.build('/escrow/single-release/change-milestone-status', {
      contractId,
      milestoneIndex: MILESTONE,
      newEvidence,
      newStatus,
      serviceProvider,
    });
  }

  dispute(contractId: string, signer: string): Promise<string> {
    return this.build('/escrow/single-release/dispute-escrow', { contractId, signer });
  }

  resolve(contractId: string, disputeResolver: string, distributions: Map<string, bigint>): Promise<string> {
    return this.build('/escrow/single-release/resolve-dispute', {
      contractId,
      disputeResolver,
      distributions: [...distributions].map(([address, amount]) => ({ address, amount: usdcNumber(amount) })),
    });
  }

  async send(signedXdr: string): Promise<void> {
    await this.post('/helper/send-transaction', { signedXdr }, SEND_TIMEOUT_SECONDS);
  }

  private async build(path: string, body: Record<string, unknown>): Promise<string> {
    const answer = await this.post(path, body, BUILD_TIMEOUT_SECONDS);
    const xdr = (answer as { unsignedTransaction?: unknown } | null)?.unsignedTransaction;
    if (typeof xdr !== 'string' || !xdr) throw new TrustlessWorkError(502, `${path} answered without a transaction`);
    return xdr;
  }

  private async post(path: string, body: Record<string, unknown>, timeoutSeconds: number): Promise<unknown> {
    const key = process.env.TRUSTLESS_WORK_API_KEY?.trim();
    if (!key) throw new TrustlessWorkError(0, 'TRUSTLESS_WORK_API_KEY is not set');
    let status: number;
    let answer: unknown;
    try {
      const response = await fetchWithTimeout(
        this.chain.fetch,
        `${this.settings.trustlessWork.apiUrl}${path}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': key },
          body: JSON.stringify(body),
          redirect: 'error',
        },
        timeoutSeconds,
      );
      status = response.status;
      answer = await response.json().catch(() => null);
    } catch (error) {
      throw new TrustlessWorkError(0, `${path}: ${(error as Error).message}`);
    }
    if (status < 200 || status >= 300) {
      const { message } = (answer ?? {}) as { message?: unknown };
      const detail = Array.isArray(message) ? message.join('; ') : message;
      throw new TrustlessWorkError(status, typeof detail === 'string' && detail ? detail : `${path} answered ${status}`);
    }
    return answer;
  }
}
