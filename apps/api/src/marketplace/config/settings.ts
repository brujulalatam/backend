import { Asset, Networks, StrKey } from '@stellar/stellar-sdk';
import { ValueError } from '@/marketplace/common/py';

/**
 * Process-wide marketplace settings, read once at startup from the environment.
 *
 * Ported from `research_agent.stellar_config` and `research_agent.x402_config`.
 * The same guards run here, so a misconfigured deployment refuses to start
 * instead of moving money on the wrong network. Unset variables fall back to
 * the network defaults; a variable set to an empty string stays empty, exactly
 * like `os.getenv(name, default)`.
 */
export type StellarNetwork = 'testnet' | 'public';

export interface StellarSettings {
  network: StellarNetwork;
  passphrase: string;
  horizonUrl: string;
  rpcUrl: string;
  /**
   * The RPC endpoint handed to browsers (PUBLIC_STELLAR_RPC_URL). Never derived from STELLAR_RPC_URL, which may be a
   * keyed provider URL; it defaults to the network's public SDF endpoint. Null when set to an empty string.
   */
  publicRpcUrl: string | null;
  friendbotUrl: string | null;
  toolRegistryContractId: string | null;
  complianceContractId: string | null;
  usdcTokenId: string | null;
  escrowContractId: string | null;
}

export interface X402Settings {
  enabled: boolean;
  facilitatorUrl: string;
  network: string;
  allowMainnet: boolean;
  isMainnet: boolean;
  usdcAddress: string | null;
  escrowContract: string | null;
  budgetMargin: number;
}

/**
 * The client-controlled escrow (contracts/usdc-escrow-v2) and its registry (contracts/tool-registry-v2).
 *
 * Nothing here holds a key that can move escrowed money: clients sign their own escrow calls, agents sign
 * deliveries with their delivery keys, and the keeper is a plain account that only pays fees for the calls any
 * account may make once a time-out has passed.
 */
export interface EscrowV2Settings {
  registryContractId: string | null;
  escrowContractId: string | null;
  /** The token the escrow holds (fixed in its constructor): Circle's USDC, whose issuer Brújula does not control. */
  tokenContractId: string | null;
  /** The first ledger the event indexer reads (the deployment ledger). */
  startLedger: number;
  indexerIntervalSeconds: number;
  keeperIntervalSeconds: number;
  keeperMaxPerCycle: number;
  /** How often the keeper extends the TTL of the contracts, their agents and open escrows. */
  ttlIntervalSeconds: number;
  /**
   * The legacy flow, where the orchestrator key settled and refunded escrows on the v1 contract, stays in the
   * code but is off unless this is set: under the v2 design no Brújula key moves escrowed money.
   */
  legacyOrchestratorSettlement: boolean;
  /** Audiences (origins) a SEP-53 sign-in message may name. */
  authAudiences: string[];
}

/**
 * Payments held by Trustless Work (https://docs.trustlesswork.com), one Stellar contract per payment.
 *
 * The client signs the deploy, the deposit, the approval and the release. Secrets are read where they are used
 * and never kept here: `TRUSTLESS_WORK_API_KEY` and `TRUSTLESS_WORK_RESOLVER_SECRET_KEY`, the key that splits a
 * disputed payment.
 */
export interface TrustlessWorkSettings {
  apiUrl: string;
  /** Issuer (G...) of the USDC the payments hold. */
  usdcIssuer: string;
  /** The same USDC as a contract (C...), which is what the payment contracts store. */
  usdcContract: string;
  /** Public address in the platform role. It charges 0 %, and no server holds its key. */
  platformAddress: string | null;
  /** Code hashes (hex) a new payment contract may run. Empty: any is accepted, and payments stay off on the public network. */
  wasmHashes: string[];
  /** Time the agent has to deliver, from the deposit. Past it the client gets the money back. */
  deliverySeconds: number;
  /** Time the client has to approve or dispute a delivery. */
  reviewSeconds: number;
  /** Pay the agent when the review time passes with no answer from the client. */
  releaseAfterReview: boolean;
  keeperIntervalSeconds: number;
  keeperMaxPerCycle: number;
}

export interface MarketplaceSettings {
  stellar: StellarSettings;
  x402: X402Settings;
  escrowV2: EscrowV2Settings;
  /**
   * Sign-in with the opaque challenges (`/api/auth/challenge`, `/api/auth/challenge-tx`), kept for clients that
   * have not moved to the SEP-53 sign-in message yet. Off: only `/api/auth/sep53-challenge` signs in.
   */
  legacyWalletChallenges: boolean;
  maxA2aTaskWords: number;
  maxA2aEstimatedUsdc: number;
  maxTeamAgents: number;
  maxTeamCapabilities: number;
  maxTeamEstimatedUsdc: number;
  prepareWalletMintCooldownSeconds: number;
  refundSweeperMaxPerCycle: number;
  refundSweeperRetryIntervalSeconds: number;
  stellarLowBalanceXlm: number;
  azureFdid: string;
  pmPlansPerHour: number;
  /** `/debug/*` runs agents for anyone who asks: off unless a developer turns it on. */
  debugEndpoints: boolean;
  /**
   * Optional: name of a header carrying the real client IP (for example
   * `CF-Connecting-IP` behind Cloudflare). Empty keeps the original behaviour:
   * the rightmost `X-Forwarded-For` entry, then the socket address.
   */
  rateLimitIpHeader: string;
  trustlessWork: TrustlessWorkSettings;
}

export const MARKETPLACE_SETTINGS = Symbol('MARKETPLACE_SETTINGS');

export const TESTNET_DEFAULTS = {
  horizonUrl: 'https://horizon-testnet.stellar.org',
  rpcUrl: 'https://soroban-testnet.stellar.org',
  friendbotUrl: 'https://friendbot.stellar.org',
  toolRegistry: 'CARJRAXMYOM7TNNCR2K4OVZTO6BYUTUIW5AB2ZHDSF5UZXBSWU7YZQBW',
  compliance: 'CA6CNNWPEP7CIOQA2YOQ425O6BVU6JUVY4375MBCO6D4FRXGN2ZCPHD2',
  usdc: 'CDUQPQI6SCMDBWK4ZKBMJGMGSJHHO5ARKDW45M7GJSEFNC44RUPD2WJQ',
  escrow: 'CAMPNA3TNE23UYM5WSTXHQWA5HGU7HL6M2T64R5VNQT5PJS6UBIXOCCO',
  /** contracts/deployments/testnet.json */
  registryV2: 'CAKRB3FZ7AAPT6QAAP4SE3NV44YL2DVSD3YZGT4A2VBSXR2WJBTEWBZC',
  escrowV2: 'CD5ZLEYLQPOOXR54HMGADBFY3PZ7PR3OVBVRBPWUVSX4KEBOTTAKDYEO',
  escrowV2StartLedger: 6340940,
  /** Circle's testnet USDC (USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5), the v2 escrow's token. */
  escrowV2Token: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
} as const;

/** Trustless Work's hosts and Circle's USDC issuer on each network. */
export const TRUSTLESS_WORK_DEFAULTS: Record<StellarNetwork, { apiUrl: string; usdcIssuer: string }> = {
  testnet: {
    apiUrl: 'https://dev.api.trustlesswork.com',
    usdcIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  },
  public: {
    apiUrl: 'https://api.trustlesswork.com',
    usdcIssuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  },
};

export const DEFAULT_AUTH_AUDIENCES = ['https://agentbrujula.com', 'https://app.agentbrujula.com'];

type Env = Record<string, string | undefined>;

/** `os.getenv(name, default)`: only an unset variable takes the default. */
function getenv(env: Env, name: string, fallback: string): string;
function getenv(env: Env, name: string, fallback: string | null): string | null;
function getenv(env: Env, name: string, fallback: string | null): string | null {
  const value = env[name];
  return value === undefined ? fallback : value;
}

function pyInt(env: Env, name: string, fallback: string): number {
  const raw = getenv(env, name, fallback).trim();
  if (!/^[+-]?\d+$/.test(raw)) throw new Error(`invalid literal for int() with base 10: '${raw}' (${name})`);
  return Number.parseInt(raw, 10);
}

function pyFloat(env: Env, name: string, fallback: string): number {
  const raw = getenv(env, name, fallback).trim();
  const value = Number(raw);
  if (raw === '' || Number.isNaN(value)) throw new Error(`could not convert string to float: '${raw}' (${name})`);
  return value;
}

export function loadStellarSettings(env: Env = process.env): StellarSettings {
  const network = getenv(env, 'STELLAR_NETWORK', 'testnet').toLowerCase();
  let defaults: {
    passphrase: string;
    horizon: string;
    rpc: string;
    friendbot: string | null;
    registry: string | null;
    compliance: string | null;
    usdc: string | null;
    escrow: string | null;
  };
  if (network === 'testnet') {
    defaults = {
      passphrase: Networks.TESTNET,
      horizon: TESTNET_DEFAULTS.horizonUrl,
      rpc: TESTNET_DEFAULTS.rpcUrl,
      friendbot: TESTNET_DEFAULTS.friendbotUrl,
      registry: TESTNET_DEFAULTS.toolRegistry,
      compliance: TESTNET_DEFAULTS.compliance,
      usdc: TESTNET_DEFAULTS.usdc,
      escrow: TESTNET_DEFAULTS.escrow,
    };
  } else if (network === 'public') {
    defaults = {
      passphrase: Networks.PUBLIC,
      horizon: 'https://horizon.stellar.org',
      rpc: 'https://soroban.stellar.org',
      friendbot: null,
      registry: null,
      compliance: null,
      usdc: null,
      escrow: null,
    };
  } else {
    throw new ValueError(`Unknown STELLAR_NETWORK='${network}'. Use 'testnet' or 'public'.`);
  }
  return {
    network,
    passphrase: defaults.passphrase,
    horizonUrl: getenv(env, 'STELLAR_HORIZON_URL', defaults.horizon),
    rpcUrl: getenv(env, 'STELLAR_RPC_URL', defaults.rpc),
    publicRpcUrl: getenv(env, 'PUBLIC_STELLAR_RPC_URL', defaults.rpc) || null,
    friendbotUrl: defaults.friendbot,
    toolRegistryContractId: getenv(env, 'TOOL_REGISTRY_CONTRACT_ID', defaults.registry),
    complianceContractId: getenv(env, 'COMPLIANCE_CONTRACT_ID', defaults.compliance),
    usdcTokenId: getenv(env, 'X402_USDC_ADDRESS', defaults.usdc),
    escrowContractId: getenv(env, 'X402_ESCROW_CONTRACT', defaults.escrow),
  };
}

export function loadX402Settings(stellar: StellarSettings, env: Env = process.env): X402Settings {
  const enabled = getenv(env, 'X402_ENABLED', 'true').toLowerCase() === 'true';
  const facilitatorUrl = getenv(env, 'X402_FACILITATOR_URL', 'https://x402.org/facilitator');
  const fromStellar = stellar.network === 'public' ? 'stellar:mainnet' : 'stellar:testnet';
  const network = getenv(env, 'X402_NETWORK', fromStellar);
  const allowMainnet = getenv(env, 'X402_ALLOW_MAINNET', 'false').toLowerCase() === 'true';
  const isMainnet = stellar.network === 'public' || network === 'stellar:mainnet';

  if (network !== fromStellar) {
    throw new Error(
      `X402_NETWORK='${network}' contradicts STELLAR_NETWORK='${stellar.network}' ` +
        `(which implies '${fromStellar}'). A payment verified against one ` +
        `network must never be honoured as payment on the other. Set both, or neither.`,
    );
  }
  if (enabled && isMainnet && allowMainnet) {
    throw new Error(
      'Refusing to start: x402 on MAINNET is disabled in this release, even with X402_ALLOW_MAINNET=true. ' +
        'The v2 escrow contracts run on testnet only until they have been audited.',
    );
  }
  if (enabled && isMainnet && !allowMainnet) {
    throw new Error(
      'Refusing to start: x402 is enabled against MAINNET but X402_ALLOW_MAINNET ' +
        'is not set. Real USDC moves on this configuration. Set ' +
        'X402_ALLOW_MAINNET=true to confirm that is intended.',
    );
  }
  if (enabled && stellar.network === 'public') {
    const missing = (
      [
        ['X402_USDC_ADDRESS', stellar.usdcTokenId],
        ['X402_ESCROW_CONTRACT', stellar.escrowContractId],
      ] as const
    )
      .filter(([, value]) => value === null)
      .map(([name]) => name);
    if (missing.length) {
      throw new Error(
        `STELLAR_NETWORK=public requires ${missing.join(', ')} to be set (no default exists on mainnet).`,
      );
    }
  }
  return {
    enabled,
    facilitatorUrl,
    network,
    allowMainnet,
    isMainnet,
    usdcAddress: stellar.usdcTokenId,
    escrowContract: stellar.escrowContractId,
    budgetMargin: pyFloat(env, 'BUDGET_MARGIN', '1.5'),
  };
}

export function loadEscrowV2Settings(stellar: StellarSettings, env: Env = process.env): EscrowV2Settings {
  const testnet = stellar.network === 'testnet';
  const audiences = getenv(env, 'AUTH_AUDIENCES', DEFAULT_AUTH_AUDIENCES.join(','))
    .split(',')
    .map((value) => value.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  for (const audience of audiences) {
    if (!/^https?:\/\/[^\s/]+$/.test(audience)) {
      throw new ValueError(`AUTH_AUDIENCES: '${audience}' is not an origin (scheme://host[:port])`);
    }
  }
  return {
    registryContractId: getenv(env, 'REGISTRY_V2_CONTRACT_ID', testnet ? TESTNET_DEFAULTS.registryV2 : null) || null,
    escrowContractId: getenv(env, 'ESCROW_V2_CONTRACT_ID', testnet ? TESTNET_DEFAULTS.escrowV2 : null) || null,
    tokenContractId: getenv(env, 'ESCROW_V2_TOKEN', testnet ? TESTNET_DEFAULTS.escrowV2Token : null) || null,
    startLedger: pyInt(env, 'ESCROW_V2_START_LEDGER', testnet ? String(TESTNET_DEFAULTS.escrowV2StartLedger) : '0'),
    indexerIntervalSeconds: pyFloat(env, 'ESCROW_V2_INDEXER_INTERVAL_SECONDS', '10'),
    keeperIntervalSeconds: pyFloat(env, 'ESCROW_V2_KEEPER_INTERVAL_SECONDS', '60'),
    keeperMaxPerCycle: pyInt(env, 'ESCROW_V2_KEEPER_MAX_PER_CYCLE', '10'),
    ttlIntervalSeconds: pyFloat(env, 'ESCROW_V2_TTL_INTERVAL_SECONDS', '21600'),
    legacyOrchestratorSettlement: getenv(env, 'LEGACY_ORCHESTRATOR_SETTLEMENT', 'false').toLowerCase() === 'true',
    authAudiences: audiences,
  };
}

export function loadTrustlessWorkSettings(stellar: StellarSettings, env: Env = process.env): TrustlessWorkSettings {
  const defaults = TRUSTLESS_WORK_DEFAULTS[stellar.network];
  const usdcIssuer = getenv(env, 'TRUSTLESS_WORK_USDC_ISSUER', '') || defaults.usdcIssuer;
  if (!StrKey.isValidEd25519PublicKey(usdcIssuer)) throw new ValueError('TRUSTLESS_WORK_USDC_ISSUER is not a Stellar account');
  const platformAddress = getenv(env, 'TRUSTLESS_WORK_PLATFORM_ADDRESS', '').trim() || null;
  if (platformAddress && !StrKey.isValidEd25519PublicKey(platformAddress)) {
    throw new ValueError('TRUSTLESS_WORK_PLATFORM_ADDRESS is not a Stellar account');
  }
  const wasmHashes = getenv(env, 'TRUSTLESS_WORK_WASM_HASHES', '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (wasmHashes.some((hash) => !/^[0-9a-f]{64}$/.test(hash))) {
    throw new ValueError('TRUSTLESS_WORK_WASM_HASHES must be SHA-256 hashes in hex, separated by commas');
  }
  return {
    apiUrl: (getenv(env, 'TRUSTLESS_WORK_API_URL', '') || defaults.apiUrl).replace(/\/+$/, ''),
    usdcIssuer,
    usdcContract: new Asset('USDC', usdcIssuer).contractId(stellar.passphrase),
    platformAddress,
    wasmHashes,
    deliverySeconds: pyInt(env, 'TRUSTLESS_WORK_DELIVERY_SECONDS', '3600'),
    reviewSeconds: pyInt(env, 'TRUSTLESS_WORK_REVIEW_SECONDS', '86400'),
    releaseAfterReview: getenv(env, 'TRUSTLESS_WORK_RELEASE_AFTER_REVIEW', 'false').toLowerCase() === 'true',
    keeperIntervalSeconds: pyFloat(env, 'TRUSTLESS_WORK_KEEPER_INTERVAL_SECONDS', '60'),
    keeperMaxPerCycle: pyInt(env, 'TRUSTLESS_WORK_KEEPER_MAX_PER_CYCLE', '5'),
  };
}

export function loadMarketplaceSettings(env: Env = process.env): MarketplaceSettings {
  const stellar = loadStellarSettings(env);
  return {
    stellar,
    x402: loadX402Settings(stellar, env),
    escrowV2: loadEscrowV2Settings(stellar, env),
    trustlessWork: loadTrustlessWorkSettings(stellar, env),
    legacyWalletChallenges: getenv(env, 'LEGACY_WALLET_CHALLENGES', 'true').toLowerCase() === 'true',
    maxA2aTaskWords: pyInt(env, 'MAX_A2A_TASK_WORDS', '5000'),
    maxA2aEstimatedUsdc: pyFloat(env, 'MAX_A2A_ESTIMATED_USDC', '5.00'),
    maxTeamAgents: pyInt(env, 'MAX_TEAM_AGENTS', '10'),
    maxTeamCapabilities: pyInt(env, 'MAX_TEAM_CAPABILITIES', '10'),
    maxTeamEstimatedUsdc: pyFloat(env, 'MAX_TEAM_ESTIMATED_USDC', '5.00'),
    prepareWalletMintCooldownSeconds: pyInt(env, 'PREPARE_WALLET_MINT_COOLDOWN_SECONDS', '3600'),
    refundSweeperMaxPerCycle: pyInt(env, 'REFUND_SWEEPER_MAX_PER_CYCLE', '10'),
    refundSweeperRetryIntervalSeconds: pyFloat(env, 'REFUND_SWEEPER_RETRY_INTERVAL_SECONDS', '600'),
    stellarLowBalanceXlm: pyFloat(env, 'STELLAR_LOW_BALANCE_XLM', '10'),
    azureFdid: getenv(env, 'AZURE_FDID', '').trim(),
    // Exactly the Next.js route's parse: `Number(PM_PLANS_PER_HOUR || "12")`.
    debugEndpoints: getenv(env, 'DEBUG_ENDPOINTS', 'false').toLowerCase() === 'true',
    pmPlansPerHour: Number(env.PM_PLANS_PER_HOUR || '12'),
    rateLimitIpHeader: (env.RATE_LIMIT_IP_HEADER ?? '').trim(),
  };
}

/** Raise a clear error if a contract ID is needed but not configured. */
export function requireContractId(name: string, value: string | null | undefined, network: StellarNetwork): string {
  if (value === null || value === undefined) {
    throw new Error(
      `${name} is not configured. Set the environment variable (STELLAR_NETWORK=${network} has no default for it).`,
    );
  }
  return value;
}
