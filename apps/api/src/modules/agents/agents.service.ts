import { Inject, Injectable } from '@nestjs/common';
import { ApiError, type Page, type PageWindow, pageOf } from '@brujula/http';
import { formatUsdc, parseUsdc } from '@/marketplace/common/usdc';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { ContractsV2 } from '@/marketplace/stellar/v2/contracts-v2';
import { EscrowV2Store } from '@/marketplace/store/escrow-v2-store';
import type { Agent, AgentDetail, AgentProfile, AgentRecord, Reputation } from '@/modules/agents/agents.interfaces';
import { chainEvent, prepareCall, type UnsignedTransaction } from '@/modules/shared/contract-call';
import { explorer } from '@/modules/shared/explorer';

@Injectable()
export class AgentsService {
  constructor(
    private readonly contracts: ContractsV2,
    private readonly store: EscrowV2Store,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async list(window: PageWindow): Promise<Page<Agent>> {
    const [count, records] = await Promise.all([
      this.contracts.read<number>('registry', 'count'),
      this.contracts.read<AgentRecord[] | null>('registry', 'list', { start: window.offset, limit: window.limit }),
    ]);
    const items = await Promise.all((records ?? []).map((record) => this.withReputation(record)));
    return pageOf(items, Number(count), window);
  }

  async get(handle: string): Promise<AgentDetail> {
    const record = await this.contracts.readOrNull<AgentRecord>('registry', 'agent', { handle }, 'UnknownAgent');
    if (!record) throw new ApiError('agent_not_found');
    const [agent, events] = await Promise.all([this.withReputation(record), this.store.eventsForHandle(handle, 50)]);
    const pages = explorer(this.settings.stellar.network);
    return { ...agent, events: events.map((event) => chainEvent(event, pages)) };
  }

  register({ handle, owner, profile }: { handle: string; owner: string; profile: AgentProfile }): Promise<UnsignedTransaction> {
    return prepareCall(this.contracts, 'registry', 'register', { owner, handle, profile: contractProfile(profile) }, owner);
  }

  async update(handle: string, profile: AgentProfile): Promise<UnsignedTransaction> {
    const owner = await this.ownerOf(handle);
    return prepareCall(this.contracts, 'registry', 'update', { handle, profile: contractProfile(profile) }, owner);
  }

  async setActive(handle: string, active: boolean): Promise<UnsignedTransaction> {
    return prepareCall(this.contracts, 'registry', 'set_active', { handle, active }, await this.ownerOf(handle));
  }

  private async ownerOf(handle: string): Promise<string> {
    const terms = await this.contracts.read<{ owner: string } | null>('registry', 'terms', { handle });
    if (!terms) throw new ApiError('agent_not_found');
    return terms.owner;
  }

  private async withReputation({ max_price, registered_at, updated_at, ...record }: AgentRecord): Promise<Agent> {
    const { completed, refunded, disputed } = await this.contracts.read<Reputation>('registry', 'reputation', { handle: String(record.handle) });
    return {
      ...record,
      max_price_usdc: formatUsdc(max_price),
      registered_at: Number(registered_at),
      updated_at: Number(updated_at),
      reputation: { completed, refunded, disputed },
    };
  }
}

const contractProfile = ({ max_price_usdc, ...profile }: AgentProfile) => ({ ...profile, max_price: parseUsdc(max_price_usdc) });
