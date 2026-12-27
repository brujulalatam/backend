import { Inject, Injectable } from '@nestjs/common';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { PaymentFlow } from '@/marketplace/trustless-work/payment-flow';
import type { ServiceStatus } from '@/modules/status/status.interfaces';

const CACHE_TTL_MS = 15_000;

interface HorizonAccount {
  balances?: { asset_type?: string; balance?: string }[];
}

@Injectable()
export class StatusService {
  private cache: { status: ServiceStatus; expires: number } | null = null;

  constructor(
    private readonly chain: StellarChain,
    private readonly orchestrator: Orchestrator,
    private readonly payments: PaymentFlow,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async status(): Promise<ServiceStatus> {
    if (this.cache && performance.now() < this.cache.expires) return this.cache.status;
    const status = await this.read();
    this.cache = { status, expires: performance.now() + CACHE_TTL_MS };
    return status;
  }

  async metrics(): Promise<string> {
    const { network, horizon_reachable: up, orchestrator } = await this.status();
    const gauge = (name: string, help: string, value: number | null) => [
      `# HELP ${name} ${help}`,
      `# TYPE ${name} gauge`,
      ...(value === null ? [] : [`${name}{network="${network}"} ${value}`]),
    ];
    return [
      ...gauge('stellar_orchestrator_xlm_balance', 'Orchestrator account XLM balance.', orchestrator.xlm_balance),
      ...gauge('stellar_horizon_up', 'Horizon reachability (1=up, 0=down).', up ? 1 : 0),
      ...gauge('stellar_orchestrator_low_balance', '1 when orchestrator XLM is below the threshold.', orchestrator.low_balance ? 1 : 0),
      '',
    ].join('\n');
  }

  private async read(): Promise<ServiceStatus> {
    const { stellar, escrowV2, x402, stellarLowBalanceXlm } = this.settings;
    const publicKey = this.orchestrator.publicKeyOrNull();
    const [reachable, balance] = await Promise.all([this.horizonReachable(), publicKey ? this.xlmBalance(publicKey) : null]);
    return {
      network: stellar.network,
      horizon_url: stellar.horizonUrl,
      horizon_reachable: reachable,
      payments: { trustless_work: this.payments.enabled(), escrow_v2: Boolean(escrowV2.escrowContractId), x402: Boolean(x402.enabled) },
      orchestrator: {
        configured: publicKey !== null,
        public_key: publicKey,
        xlm_balance: balance,
        min_balance_xlm: stellarLowBalanceXlm,
        low_balance: balance !== null && balance < stellarLowBalanceXlm,
      },
    };
  }

  private async horizonReachable(): Promise<boolean> {
    const response = await fetchWithTimeout(this.chain.fetch, this.settings.stellar.horizonUrl, {}, 5).catch(() => null);
    return response !== null && response.status < 500;
  }

  private async xlmBalance(publicKey: string): Promise<number | null> {
    const response = await fetchWithTimeout(this.chain.fetch, `${this.settings.stellar.horizonUrl}/accounts/${publicKey}`, {}, 30).catch(() => null);
    const account = response?.status === 200 ? ((await response.json().catch(() => null)) as HorizonAccount | null) : null;
    if (!account) return null;
    const balance = Number(account.balances?.find((entry) => entry.asset_type === 'native')?.balance ?? 0);
    return Number.isNaN(balance) ? null : balance;
  }
}
