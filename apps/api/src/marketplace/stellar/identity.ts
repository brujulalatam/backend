import { Inject, Injectable } from '@nestjs/common';
import { attempt, parseJson } from '@brujula/http';
import { Address, Asset, Keypair, Operation, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { RuntimeError, ValueError } from '@/marketplace/common/py';
import { scBool, scString, scU32 } from '@/marketplace/stellar/scval-read';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';
import {
  assemble,
  buildInvokeTx,
  ScVal,
  simulationError,
  simulationResult,
  throwawayAccount,
  waitForTxConfirmation,
} from '@/marketplace/stellar/soroban';

/**
 * Agent identity: the 8004 registry (`research_agent.identity_8004`) and the
 * classic-account helpers used by onboarding (`research_agent.stellar_identity`).
 *
 * 8004 is not a Stellar primitive: it began as ERC-8004 on Ethereum, and the
 * Soroban implementation is the third-party `trionlabs/stellar-8004`. What
 * matters is the wallet link: the address an agent is paid at is read from a
 * registry neither side controls, and the provenance ("8004" or "local") is
 * always returned with it.
 */
export const ENV_REGISTRY = 'IDENTITY_8004_CONTRACT';
export const DEFAULT_TESTNET_REGISTRY = 'CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH';
export const DEFAULT_REP_ASSET_CONTRACT = 'CDJCWXFHMO3QSZJNP6ZPQKOB4Z6EC6R5SBOOBJ5ULIWPW4FYD4N2KTVY';
export const DEFAULT_REP_ASSET_ISSUER = 'GDABMVSW6QMLZAPOUUW4ZSXN4WLPHAHXFDMTG3FDKMBVXHH6FDHJZ7ON';

export class IdentityNotConfigured extends RuntimeError {
  override name = 'IdentityNotConfigured';
}

export function registryContract(
  passphrase: string,
  contractId?: string | null,
  env: Record<string, string | undefined> = process.env,
): string {
  const cid = (contractId || env[ENV_REGISTRY] || '').trim();
  if (cid) return cid;
  if ((passphrase || '').includes('Test SDF')) return DEFAULT_TESTNET_REGISTRY;
  throw new IdentityNotConfigured(
    `${ENV_REGISTRY} is not set and there is no default outside testnet. The mainnet registry is a ` +
      'different contract and pointing at the wrong one would link agents to identities nobody can resolve.',
  );
}

@Injectable()
export class Identity8004 {
  constructor(
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  private async read(fn: string, params: xdr.ScVal[], contractId?: string | null): Promise<xdr.ScVal | null> {
    const cid = registryContract(this.settings.stellar.passphrase, contractId);
    const server = this.chain.rpc();
    const tx = buildInvokeTx({
      source: throwawayAccount(Keypair.random().publicKey()),
      passphrase: this.settings.stellar.passphrase,
      contractId: cid,
      fn,
      params,
      baseFee: 1000,
      timeout: 60,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    if (error) throw new RuntimeError(`8004 ${fn} simulate error: ${error}`);
    return simulationResult(sim);
  }

  /** A signed write to the registry. Writes need a keypair; reads never do. */
  async invokeWrite(kp: Keypair | null, fn: string, params: xdr.ScVal[], contractId?: string | null) {
    if (!kp) throw new ValueError(`${fn} writes to the registry and needs a keypair`);
    const cid = registryContract(this.settings.stellar.passphrase, contractId);
    const server = this.chain.rpc();
    const source = await server.getAccount(kp.publicKey());
    const tx = buildInvokeTx({
      source,
      passphrase: this.settings.stellar.passphrase,
      contractId: cid,
      fn,
      params,
      baseFee: 1000,
      timeout: 60,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    if (error) throw new RuntimeError(`8004 ${fn} simulate error: ${error}`);
    const prepared = assemble(tx, sim);
    prepared.sign(kp);
    const resp = await server.sendTransaction(prepared);
    const confirmation = await waitForTxConfirmation(server, resp.hash);
    return { hash: resp.hash, status: confirmation.status, error: confirmation.error, result: simulationResult(sim) };
  }

  async registerAgent(kp: Keypair, agentUri: string, contractId?: string | null) {
    const out = await this.invokeWrite(
      kp,
      'register_with_uri',
      [ScVal.address(kp.publicKey()), ScVal.string(agentUri)],
      contractId,
    );
    const { result } = out;
    return { ...out, agent_id: (result && attempt(() => scU32(result))) ?? null };
  }

  setAgentWallet(kp: Keypair, agentId: number, wallet: string, contractId?: string | null) {
    return this.invokeWrite(
      kp,
      'set_agent_wallet',
      [ScVal.address(kp.publicKey()), ScVal.u32(Math.trunc(agentId)), ScVal.address(wallet)],
      contractId,
    );
  }

  /** The payment wallet linked to an agent id, or null. */
  async getAgentWallet(agentId: number, contractId?: string | null): Promise<string | null> {
    const val = await this.read('get_agent_wallet', [ScVal.u32(Math.trunc(agentId))], contractId);
    if (!val || val.type === 'scvVoid') return null;
    return attempt(() => Address.fromScVal(val).toString()) ?? null;
  }

  async agentExists(agentId: number, contractId?: string | null): Promise<boolean> {
    const val = await this.read('agent_exists', [ScVal.u32(Math.trunc(agentId))], contractId);
    return (val && attempt(() => scBool(val))) ?? false;
  }

  async findOwner(agentId: number, contractId?: string | null): Promise<string | null> {
    const val = await this.read('find_owner', [ScVal.u32(Math.trunc(agentId))], contractId);
    if (!val || val.type === 'scvVoid') return null;
    return attempt(() => Address.fromScVal(val).toString()) ?? null;
  }

  async agentUri(agentId: number, contractId?: string | null): Promise<string | null> {
    const val = await this.read('agent_uri', [ScVal.u32(Math.trunc(agentId))], contractId).catch((error: unknown) => {
      if (error instanceof RuntimeError) return null;
      throw error;
    });
    return (val && attempt(() => scString(val).toString('utf8'))) ?? null;
  }

  /** The address to pay and where it came from: `"8004"` only when the registry answered. */
  async resolvePaymentAddress(
    agentId: number | null | undefined,
    fallback: string,
    contractId?: string | null,
  ): Promise<[string, '8004' | 'local']> {
    if (agentId === null || agentId === undefined) return [fallback, 'local'];
    const linked = await this.getAgentWallet(agentId, contractId).catch(() => null);
    return linked ? [linked, '8004'] : [fallback, 'local'];
  }
}

/** Classic-account helpers: Friendbot funding, the capability manifest, the REP trustline. */
@Injectable()
export class StellarAccounts {
  constructor(
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  get repAssetContract(): string {
    return process.env.REP_ASSET_CONTRACT ?? DEFAULT_REP_ASSET_CONTRACT;
  }

  get repAssetIssuer(): string {
    return process.env.REP_ASSET_ISSUER ?? DEFAULT_REP_ASSET_ISSUER;
  }

  /** Fund via Friendbot; false on networks without one (mainnet). */
  async fundTestnet(publicKey: string): Promise<boolean> {
    const friendbot = this.settings.stellar.friendbotUrl;
    if (!friendbot) return false;
    const url = new URL(friendbot);
    url.searchParams.set('addr', publicKey);
    const resp = await fetchWithTimeout(this.chain.fetch, url.toString(), {}, 30);
    return resp.status === 200;
  }

  /** Publish capabilities as `manage_data` entries on the agent's account. */
  async setCapabilityManifest(
    keypair: Keypair,
    capabilities: string[],
    modelTier: string,
    rateStroops: number,
  ): Promise<string> {
    const horizon = this.chain.horizon();
    const account = await horizon.loadAccount(keypair.publicKey());
    const builder = new TransactionBuilder(account, { fee: '100', networkPassphrase: this.settings.stellar.passphrase });
    for (const cap of capabilities) builder.addOperation(Operation.manageData({ name: `cap:${cap}`, value: '1' }));
    builder.addOperation(Operation.manageData({ name: 'model_tier', value: modelTier }));
    builder.addOperation(Operation.manageData({ name: 'rate_stroops', value: String(rateStroops) }));
    const tx = builder.setTimeout(30).build();
    tx.sign(keypair);
    const resp = await horizon.submitTransaction(tx);
    return (resp as { hash: string }).hash;
  }

  /** Trustline to the REP asset. */
  async establishRepTrustline(keypair: Keypair, issuer?: string): Promise<string> {
    const horizon = this.chain.horizon();
    const account = await horizon.loadAccount(keypair.publicKey());
    const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: this.settings.stellar.passphrase })
      .addOperation(Operation.changeTrust({ asset: new Asset('REP', issuer ?? this.repAssetIssuer) }))
      .setTimeout(30)
      .build();
    tx.sign(keypair);
    const resp = await horizon.submitTransaction(tx);
    return (resp as { hash: string }).hash;
  }

  /** Read the `manage_data` capability manifest from Horizon. */
  async readCapabilityManifest(
    publicKey: string,
  ): Promise<{ capabilities: string[]; model_tier: string | null; rate_stroops: number | null }> {
    const resp = await fetchWithTimeout(
      this.chain.fetch,
      `${this.settings.stellar.horizonUrl}/accounts/${encodeURIComponent(publicKey)}`,
      { headers: { Accept: 'application/json' } },
      30,
    );
    if (!resp.ok) throw new RuntimeError(`Horizon returned ${resp.status} for account ${publicKey}`);
    const account = (await resp.json()) as { data?: Record<string, string> };
    const capabilities: string[] = [];
    let modelTier: string | null = null;
    let rateStroops: number | null = null;
    for (const [key, b64] of Object.entries(account.data ?? {})) {
      const value = Buffer.from(b64, 'base64').toString('utf8');
      if (key.startsWith('cap:')) capabilities.push(key.slice(4));
      else if (key === 'model_tier') modelTier = value;
      else if (key === 'rate_stroops') {
        if (!/^\s*[+-]?\d+\s*$/.test(value)) throw new ValueError(`invalid literal for int() with base 10: '${value}'`);
        rateStroops = Number.parseInt(value, 10);
      }
    }
    return { capabilities, model_tier: modelTier, rate_stroops: rateStroops };
  }
}

/** The 8004 id of an agent, from `AGENT_8004_IDS` (a JSON object by handle), or null. */
export function agent8004Id(handle: string, env: Record<string, string | undefined> = process.env): number | null {
  const ids = parseJson(env.AGENT_8004_IDS ?? '') as Record<string, unknown> | null;
  const id = Number.parseInt(String(ids?.[handle] ?? ''), 10);
  return Number.isNaN(id) ? null : id;
}
