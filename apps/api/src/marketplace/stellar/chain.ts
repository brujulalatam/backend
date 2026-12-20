import { Inject, Injectable } from '@nestjs/common';
import { Horizon, rpc } from '@stellar/stellar-sdk';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';

/**
 * Network clients, behind one injectable so tests can replace every outbound
 * call (Soroban RPC, Horizon, plain HTTP) with fakes.
 *
 * One Soroban client is kept per RPC URL for the life of the process, as the
 * Python `get_soroban_server` lru_cache did: reusing it keeps the connection
 * warm instead of paying connection setup on every request.
 */
export type SorobanRpc = Pick<
  rpc.Server,
  | 'getAccount'
  | 'simulateTransaction'
  | 'prepareTransaction'
  | 'sendTransaction'
  | 'getTransaction'
  | 'getHealth'
  | 'getLedgerEntries'
  | 'getLatestLedger'
  | 'getEvents'
>;

export type HorizonClient = Pick<Horizon.Server, 'loadAccount' | 'submitTransaction'>;

export type HttpFetch = (input: string, init?: RequestInit) => Promise<Response>;

@Injectable()
export class StellarChain {
  private readonly rpcClients = new Map<string, SorobanRpc>();

  constructor(@Inject(MARKETPLACE_SETTINGS) protected readonly settings: MarketplaceSettings) {}

  /** Shared Soroban RPC client for `url` (default: the configured RPC). */
  rpc(url?: string | null): SorobanRpc {
    const target = url || this.settings.stellar.rpcUrl;
    let client = this.rpcClients.get(target);
    if (!client) {
      client = new rpc.Server(target, { allowHttp: target.startsWith('http://') });
      this.rpcClients.set(target, client);
    }
    return client;
  }

  /** Horizon client for `url` (default: the configured Horizon). */
  horizon(url?: string | null): HorizonClient {
    const target = url || this.settings.stellar.horizonUrl;
    return new Horizon.Server(target, { allowHttp: target.startsWith('http://') });
  }

  /** Plain HTTP for Horizon REST reads, the x402 facilitator and Friendbot. */
  fetch: HttpFetch = (input, init) => globalThis.fetch(input, init);
}

/** `fetch` with a timeout in seconds, like `httpx` with `timeout=`. */
export async function fetchWithTimeout(
  http: HttpFetch,
  url: string,
  init: RequestInit = {},
  timeoutSeconds = 30,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  try {
    return await http(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
