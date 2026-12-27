import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApiError, type Page, type PageWindow, pageOf } from '@brujula/http';
import { Keypair } from '@stellar/stellar-sdk';
import { errorMessage, sleep } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { KnowledgeService, queryHebbian } from '@/marketplace/hebbian/knowledge-store';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';
import { StellarAccounts } from '@/marketplace/stellar/identity';
import { readSigned, sendSigned } from '@/marketplace/stellar/relay';
import { type RatedTool, stroopsToXlm, type ToolEntry, ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { matchCapabilities } from '@/marketplace/team/team';
import type { Balance, Deactivation, Listing, ListingDetail, Match, NewListing } from '@/modules/listings/listings.interfaces';
import type { UnsignedTransaction } from '@/modules/shared/contract-call';
import type { EventStream } from '@/modules/shared/event-stream';

/** What tests and demos left behind. */
const TEST_HANDLE = /^(test-|demo-)/;
/** Horizon shows a new account a ledger after Friendbot answers. */
const FUNDED_WAIT_MS = 2_000;

@Injectable()
export class ListingsService {
  private readonly logger = new Logger('Listings');

  constructor(
    private readonly registry: ToolRegistry,
    private readonly chain: StellarChain,
    private readonly accounts: StellarAccounts,
    private readonly knowledge: KnowledgeService,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async list({ include_test, ...window }: PageWindow & { include_test: boolean }): Promise<Page<Listing>> {
    const tools = (await this.registry.listActiveFull()).filter((tool) => include_test || !TEST_HANDLE.test(tool.handle));
    const page = new Set(tools.slice(window.offset, window.offset + window.limit));
    return pageOf((await this.registry.listWithRep((tool) => page.has(tool))).map(listingOf), tools.length, window);
  }

  async get(handle: string): Promise<ListingDetail> {
    const [tool] = await this.registry.listWithRep((entry) => entry.handle === handle);
    if (!tool) throw new ApiError('agent_not_found');
    const [balances, manifest] = await Promise.all([this.balances(tool.agent), this.accounts.readCapabilityManifest(tool.agent)]);
    return { ...listingOf(tool), balances, manifest };
  }

  async search(capabilities: string[], budgetXlm: number): Promise<{ matches: Match[]; knowledge_nodes: number }> {
    const suited = (tool: ToolEntry) => stroopsToXlm(tool.rate_stroops) <= budgetXlm && matchCapabilities(tool.capabilities, capabilities);
    const [tools, knowledge] = await Promise.all([this.registry.listWithRep(suited), this.knowledge.load()]);
    const [favourite, confidence] = queryHebbian(knowledge, capabilities);
    const matches = tools.map((tool) => ({ ...listingOf(tool), confidence: tool.handle === favourite ? confidence : null }));
    matches.sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0) || b.reputation - a.reputation);
    return { matches, knowledge_nodes: knowledge?.graph.nodes.size ?? 0 };
  }

  /** Whether a demo agent can be created here at all, known before the stream starts. */
  requireFunding(): void {
    if (!this.settings.stellar.friendbotUrl) throw new ApiError('funding_unavailable');
  }

  async create(listing: NewListing, stream: EventStream): Promise<void> {
    const key = Keypair.random();
    const agent = key.publicKey();
    stream.send('progress', 'The account was created', { step: 'keypair', agent });
    const steps = {
      fund: () => this.fund(agent),
      manifest: () => this.accounts.setCapabilityManifest(key, listing.capabilities, listing.tier, listing.rate_stroops),
      trustline: () => this.accounts.establishRepTrustline(key),
      register: () => this.register(key, listing),
    };
    for (const [step, run] of Object.entries(steps)) {
      const failed = await run().then(
        (txHash) => stream.send('progress', 'Done', { step, tx_hash: txHash }),
        (error: unknown) => ({ error }),
      );
      if (!failed) continue;
      this.logger.warn(`Listing ${listing.handle} stopped at ${step}: ${errorMessage(failed.error)}`);
      stream.fail(step === 'fund' ? 'funding_failed' : 'transaction_failed', { step });
      return;
    }
    this.registry.invalidateCache();
    stream.send('complete', 'The agent is listed', { handle: listing.handle, agent });
  }

  async prepareDeactivation(wallet: string, handle: string): Promise<UnsignedTransaction> {
    await this.requireOwn(wallet, handle);
    const built = await this.registry.buildDeactivateTx(wallet, handle).catch((cause: unknown) => {
      throw new ApiError('transaction_not_built', { cause, data: { reason: errorMessage(cause) } });
    });
    return {
      unsigned_xdr: built.unsigned_xdr,
      contract_id: this.settings.stellar.toolRegistryContractId ?? '',
      function: 'deactivate_tool',
      source: wallet,
      network_passphrase: this.settings.stellar.passphrase,
      other_signers: [],
    };
  }

  /** The agent and the source of the transaction must both be the caller's. */
  async submitDeactivation(wallet: string, handle: string, signedXdr: string): Promise<Deactivation> {
    await this.requireOwn(wallet, handle);
    const { envelope, source } = readSigned(signedXdr, this.settings.stellar.passphrase);
    if (source !== wallet) throw new ApiError('wallet_mismatch');
    const { hash, confirmed } = await sendSigned(this.chain.rpc(), envelope, 30);
    if (confirmed) this.registry.invalidateCache();
    return { handle, tx_hash: hash, confirmed };
  }

  private async requireOwn(wallet: string, handle: string): Promise<void> {
    const tool = await this.registry.find(handle);
    if (!tool) throw new ApiError('agent_not_found');
    if (tool.agent !== wallet) throw new ApiError('agent_not_yours');
  }

  private async fund(account: string): Promise<null> {
    if (!(await this.accounts.fundTestnet(account))) throw new Error('Friendbot did not fund the account');
    await sleep(FUNDED_WAIT_MS);
    return null;
  }

  private register(key: Keypair, { handle, url, capabilities, tier, rate_stroops, max_tokens }: NewListing): Promise<string> {
    return this.registry.submitRegisterTool(key, {
      handle,
      url: url.endsWith(handle) ? url : `${url}/${handle}`,
      capabilities,
      modelTier: tier,
      rateStroops: rate_stroops,
      maxTokens: max_tokens,
    });
  }

  private async balances(account: string): Promise<Balance[]> {
    const url = `${this.settings.stellar.horizonUrl}/accounts/${encodeURIComponent(account)}`;
    const response = await fetchWithTimeout(this.chain.fetch, url, { headers: { Accept: 'application/json' } }, 30);
    if (response.status === 404) throw new ApiError('account_not_found');
    if (!response.ok) throw new Error(`Horizon answered ${response.status} for ${account}`);
    const { balances = [] } = (await response.json()) as { balances?: { asset_type: string; asset_code?: string; balance: string }[] };
    return balances.map((entry) => ({ asset: entry.asset_type === 'native' ? 'XLM' : (entry.asset_code ?? entry.asset_type), balance: entry.balance }));
  }
}

const listingOf = (tool: RatedTool): Listing => ({
  handle: tool.handle,
  agent: tool.agent,
  tier: tool.model_tier,
  capabilities: tool.capabilities,
  rate_xlm: stroopsToXlm(tool.rate_stroops),
  reputation: tool.rep_score,
});
