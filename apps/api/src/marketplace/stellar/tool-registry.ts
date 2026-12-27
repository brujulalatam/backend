import { Inject, Injectable } from '@nestjs/common';
import { Keypair, scValToNative, type xdr } from '@stellar/stellar-sdk';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings, requireContractId } from '@/marketplace/config/settings';
import { RuntimeError, ValueError } from '@/marketplace/common/py';
import { StellarChain } from '@/marketplace/stellar/chain';
import {
  assemble,
  buildInvokeTx,
  ScVal,
  simulateRead,
  simulationError,
  throwawayAccount,
} from '@/marketplace/stellar/soroban';

/**
 * Client for the `tool-registry` and `compression-compliance` contracts.
 * Port of `research_agent.soroban_client`.
 */
export const STROOPS_PER_XLM = 10_000_000;
const CACHE_TTL_MS = 60_000;

export interface ToolEntry {
  agent: string;
  handle: string;
  url: string;
  capabilities: string[];
  model_tier: string;
  rate_stroops: number;
  max_tokens: number;
  active: boolean;
  regis: number;
  /** Added by routes that look the reputation up. */
  rep_score?: number;
}

export function stroopsToXlm(stroops: number): number {
  return stroops / STROOPS_PER_XLM;
}

function str(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return String(value);
}

function int(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

export function parseToolEntry(native: unknown): ToolEntry {
  if (!native || typeof native !== 'object' || Array.isArray(native)) {
    throw new ValueError(`Unexpected ScVal type for ToolEntry: ${typeof native}`);
  }
  const item = native as Record<string, unknown>;
  return {
    agent: str(item.agent ?? ''),
    handle: str(item.handle ?? ''),
    url: str(item.url ?? ''),
    capabilities: Array.isArray(item.capabilities) ? item.capabilities.map(str) : [],
    model_tier: str(item.model_tier ?? ''),
    rate_stroops: int(item.rate_stroops),
    max_tokens: int(item.max_tokens),
    active: Boolean(item.active ?? false),
    regis: int(item.regis),
  };
}

/** A tool with the REP its agent holds. */
export type RatedTool = ToolEntry & { rep_score: number };

@Injectable()
export class ToolRegistry {
  private cache: { data: ToolEntry[] | null; expires: number } = { data: null, expires: 0 };

  constructor(
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  private contractId(): string {
    return requireContractId(
      'TOOL_REGISTRY_CONTRACT_ID',
      this.settings.stellar.toolRegistryContractId,
      this.settings.stellar.network,
    );
  }

  private read(fn: string, params: xdr.ScVal[] = [], contractId?: string): Promise<xdr.ScVal | null> {
    return simulateRead(
      this.chain.rpc(),
      this.settings.stellar.passphrase,
      throwawayAccount(Keypair.random().publicKey()),
      contractId ?? this.contractId(),
      fn,
      params,
    );
  }

  /** Drop the cached registry listing (after register/deactivate). */
  invalidateCache(): void {
    this.cache = { data: null, expires: 0 };
  }

  /** All active tools with full details; cached for 60 seconds. */
  async listActiveFull(): Promise<ToolEntry[]> {
    const now = performance.now();
    if (this.cache.data !== null && now < this.cache.expires) return this.cache.data;
    const result = await this.read('list_active_full');
    const native: unknown = result ? scValToNative(result) : null;
    if (!Array.isArray(native)) throw new ValueError(`Unexpected result type: ${typeof native}`);
    const entries = native
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
      .map((item) => parseToolEntry(item));
    this.cache = { data: entries, expires: performance.now() + CACHE_TTL_MS };
    return entries;
  }

  /** The active tool with this handle. */
  async find(handle: string): Promise<ToolEntry | undefined> {
    return (await this.listActiveFull()).find((tool) => tool.handle === handle);
  }

  /** The active tools with their reputation, 0 when it cannot be read. */
  async listWithRep(wanted: (tool: ToolEntry) => boolean = () => true): Promise<RatedTool[]> {
    const tools = (await this.listActiveFull()).filter(wanted);
    return Promise.all(tools.map(async (tool) => ({ ...tool, rep_score: await this.getRep(tool.agent).catch(() => 0) })));
  }

  async getTool(handle: string): Promise<ToolEntry> {
    const result = await this.read('get_tool', [ScVal.string(handle)]);
    return parseToolEntry(result ? scValToNative(result) : null);
  }

  /** REP token balance of an agent. */
  async getRep(agentAddress: string): Promise<number> {
    const result = await this.read('get_rep', [ScVal.address(agentAddress)]);
    return int(result ? scValToNative(result) : 0);
  }

  /** Unsigned `deactivate_tool(agent, handle)` for the agent's own wallet to sign. */
  async buildDeactivateTx(agentPublic: string, handle: string): Promise<{ unsigned_xdr: string; handle: string }> {
    const server = this.chain.rpc();
    const source = await server.getAccount(agentPublic);
    const tx = buildInvokeTx({
      source,
      passphrase: this.settings.stellar.passphrase,
      contractId: this.contractId(),
      fn: 'deactivate_tool',
      params: [ScVal.address(agentPublic), ScVal.string(handle)],
      baseFee: 100,
      timeout: 30,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    if (error) throw new RuntimeError(`Simulate error: ${error}`);
    return { unsigned_xdr: assemble(tx, sim).toXDR(), handle };
  }

  private async submitSigned(signer: Keypair, fn: string, params: xdr.ScVal[]): Promise<string> {
    const server = this.chain.rpc();
    const source = await server.getAccount(signer.publicKey());
    const tx = buildInvokeTx({
      source,
      passphrase: this.settings.stellar.passphrase,
      contractId: this.contractId(),
      fn,
      params,
      baseFee: 100,
      timeout: 30,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    if (error) throw new RuntimeError(`Simulate error: ${error}`);
    const prepared = assemble(tx, sim);
    prepared.sign(signer);
    const resp = await server.sendTransaction(prepared);
    return resp.hash;
  }

  /** `register_tool(...)`, signed by the agent. */
  submitRegisterTool(
    agent: Keypair,
    entry: { handle: string; url: string; capabilities: string[]; modelTier: string; rateStroops: number; maxTokens: number },
  ): Promise<string> {
    return this.submitSigned(agent, 'register_tool', [
      ScVal.address(agent.publicKey()),
      ScVal.string(entry.handle),
      ScVal.string(entry.url),
      ScVal.vec(entry.capabilities.map((c) => ScVal.string(c))),
      ScVal.string(entry.modelTier),
      ScVal.i128(entry.rateStroops),
      ScVal.u32(entry.maxTokens),
    ]);
  }

  /** `update_tool(...)`, signed by the owning agent. */
  submitUpdateTool(
    agent: Keypair,
    entry: { handle: string; url: string; capabilities: string[]; modelTier: string; rateStroops: number; maxTokens: number },
  ): Promise<string> {
    return this.submitSigned(agent, 'update_tool', [
      ScVal.address(agent.publicKey()),
      ScVal.string(entry.handle),
      ScVal.string(entry.url),
      ScVal.vec(entry.capabilities.map((c) => ScVal.string(c))),
      ScVal.string(entry.modelTier),
      ScVal.i128(entry.rateStroops),
      ScVal.u32(entry.maxTokens),
    ]);
  }

  /** `claim_task(requester, task_id, handle, deadline)`, signed by the requester. */
  submitClaimTask(requester: Keypair, taskId: string, handle: string, deadline: number): Promise<string> {
    return this.submitSigned(requester, 'claim_task', [
      ScVal.address(requester.publicKey()),
      ScVal.string(taskId),
      ScVal.string(handle),
      ScVal.u64(deadline),
    ]);
  }

  /** The compression compliance contract (read-only). Not used by any route. */
  async verifyCompression(taskId: string, inputTokens: number, outputTokens: number, maxRatioPct: number): Promise<boolean> {
    const contractId = requireContractId(
      'COMPLIANCE_CONTRACT_ID',
      this.settings.stellar.complianceContractId,
      this.settings.stellar.network,
    );
    const result = await this.read(
      'verify_compression',
      [ScVal.string(taskId), ScVal.u32(inputTokens), ScVal.u32(outputTokens), ScVal.u32(maxRatioPct)],
      contractId,
    );
    return Boolean(result ? scValToNative(result) : false);
  }
}
