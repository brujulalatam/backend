import { Global, type INestApplication, Module } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import { AccessService, type Person } from '@brujula/code-review';
import { PG_POOL } from '@brujula/database';
import { Keypair } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import { type Mock, vi } from 'vitest';
import { WalletAuthService } from '@/marketplace/auth/wallet-auth.service';
import { SESSION_TOKENS, type SessionTokens } from '@/marketplace/auth/session-tokens';
import { sep53Digest } from '@/marketplace/auth/wallet-signature';
import { loadMarketplaceSettings, MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { RateLimiter } from '@/marketplace/http/rate-limiter';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { PmService } from '@/marketplace/pm/pm.service';
import { RefundSweeperScheduler } from '@/marketplace/refunds/refund-sweeper.scheduler';
import { EscrowKeeper } from '@/marketplace/escrow-v2/escrow-keeper';
import { PaymentsKeeper } from '@/marketplace/trustless-work/payments.keeper';
import { EscrowEventIndexer } from '@/marketplace/escrow-v2/event-indexer';
import { StellarHealth } from '@/marketplace/routes/system.controller';
import { StellarChain } from '@/marketplace/stellar/chain';
import { ToolRegistry, type ToolEntry } from '@/marketplace/stellar/tool-registry';
import { TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';

/**
 * Test harness for the marketplace routes: the real `MarketplaceModule` on
 * an in-memory Postgres, with every network edge faked.
 *
 * - `chain.http` answers `fetch` (Horizon REST, the x402 facilitator,
 *   Friendbot, mcp-meta, the LLM). Unrouted URLs fail like an unreachable
 *   host (`TypeError: fetch failed`).
 * - `chain.rpcStub` / `chain.horizonStub` stand in for the Soroban RPC and
 *   Horizon SDK clients (`vi.fn()` methods to program per test).
 * - Services can be monkeypatched like the Python tests did, with
 *   `vi.spyOn(h.app.get(ToolRegistry), 'listActiveFull')`.
 * - The refund sweeper is not scheduled.
 */
export type FetchHandler = (url: string, init: RequestInit) => Response | Promise<Response>;

interface Route {
  method: string;
  match: (url: string) => boolean;
  handler: FetchHandler;
}

export class FakeHttp {
  readonly calls: { url: string; init: RequestInit }[] = [];
  private routes: Route[] = [];

  /** Answer `method` requests whose URL starts with `prefix` (or matches the RegExp). Later routes win. */
  on(method: string, prefix: string | RegExp, handler: FetchHandler): this {
    const match =
      typeof prefix === 'string' ? (url: string) => url.startsWith(prefix) : (url: string) => prefix.test(url);
    this.routes.unshift({ method: method.toUpperCase(), match, handler });
    return this;
  }

  reset(): void {
    this.routes = [];
    this.calls.length = 0;
  }

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    this.calls.push({ url, init });
    if (init.signal?.aborted) throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const method = (init.method ?? 'GET').toUpperCase();
    const route = this.routes.find((r) => r.method === method && r.match(url));
    if (!route) throw new TypeError(`fetch failed (no fake route for ${method} ${url})`);
    return route.handler(url, init);
  };
}

/** A JSON `Response`. */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export class FakeChain extends StellarChain {
  readonly http = new FakeHttp();
  readonly rpcStub: Record<
    | 'getAccount'
    | 'simulateTransaction'
    | 'sendTransaction'
    | 'getTransaction'
    | 'getHealth'
    | 'getLatestLedger'
    | 'getLedgerEntries'
    | 'getEvents'
    | 'prepareTransaction',
    Mock
  > = {
    getAccount: vi.fn(),
    simulateTransaction: vi.fn(),
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(),
    getHealth: vi.fn(async () => ({ status: 'healthy' })),
    getLatestLedger: vi.fn(),
    getLedgerEntries: vi.fn(),
    getEvents: vi.fn(async () => ({ events: [], latestLedger: 1, cursor: '' })),
    prepareTransaction: vi.fn(),
  };
  readonly horizonStub: Record<'loadAccount' | 'submitTransaction', Mock> = {
    loadAccount: vi.fn(),
    submitTransaction: vi.fn(),
  };

  override rpc(): ReturnType<StellarChain['rpc']> {
    return this.rpcStub as unknown as ReturnType<StellarChain['rpc']>;
  }

  override horizon(): ReturnType<StellarChain['horizon']> {
    return this.horizonStub as unknown as ReturnType<StellarChain['horizon']>;
  }

  override fetch = this.http.fetch as StellarChain['fetch'];
}

/** Baseline environment of the suite: testnet, x402 on, no orchestrator key, a fixed session secret. */
export const BASE_ENV: Record<string, string | undefined> = {
  STELLAR_NETWORK: 'testnet',
  STELLAR_RPC_URL: 'https://soroban-testnet.stellar.org',
  STELLAR_HORIZON_URL: 'https://horizon-testnet.stellar.org',
  X402_ENABLED: 'true',
  X402_FACILITATOR_URL: 'https://facilitator.test',
  X402_NETWORK: 'stellar:testnet',
  X402_ESCROW_CONTRACT: 'CAMPNA3TNE23UYM5WSTXHQWA5HGU7HL6M2T64R5VNQT5PJS6UBIXOCCO',
  X402_USDC_ADDRESS: 'CDUQPQI6SCMDBWK4ZKBMJGMGSJHHO5ARKDW45M7GJSEFNC44RUPD2WJQ',
  ORCHESTRATOR_SECRET_KEY: undefined,
  // The suite exercises the legacy v1 flow; its own tests switch it off.
  LEGACY_ORCHESTRATOR_SETTLEMENT: 'true',
  KEEPER_SECRET_KEY: undefined,
  TRUSTLESS_WORK_API_KEY: undefined,
  TRUSTLESS_WORK_PLATFORM_ADDRESS: undefined,
  TRUSTLESS_WORK_RESOLVER_SECRET_KEY: undefined,
  AGENT_DELIVERY_SECRETS: undefined,
  AUTH_AUDIENCES: 'https://app.test',
  SESSION_TOKEN_SECRET: 'test-session-secret-0123456789abcdef-0123456789',
  MCP_META_URL: 'http://mcp.test',
  MCP_META_API_KEY: undefined,
  AUTH_FREE_KEY: undefined,
  AUTH_PAID_KEY: undefined,
  AZURE_FDID: undefined,
  EVIDENCE_CONTRACT: undefined,
  IDENTITY_8004_CONTRACT: undefined,
  AGENT_8004_IDS: undefined,
  OPENROUTER_API_KEY: undefined,
  RATE_LIMIT_IP_HEADER: undefined,
  PM_PLANS_PER_HOUR: undefined,
};

/**
 * The waitlist, which the API gets from the code review module. Wallets are approved unless listed in
 * `refused`; `person` knows the GitHub sessions `signIn` handed out.
 */
export class FakeAccess {
  readonly refused = new Set<string>();
  readonly linked = new Map<string, number>();
  readonly admins = new Set<number>();
  private readonly people = new Map<string, Person>();

  /** A GitHub session token for a person with this standing. */
  signIn(id: number, status: Person['status'] = 'approved'): string {
    const token = `github-${id}-${status}`;
    this.people.set(token, { user: { id, login: `user${id}`, name: null, avatarUrl: '' }, status });
    return token;
  }

  person = async (token: string | null | undefined): Promise<Person | null> => this.people.get(token ?? '') ?? null;
  isAdmin = (userId: number): boolean => this.admins.has(userId);
  linkWallet = async (userId: number, wallet: string): Promise<void> => void this.linked.set(wallet, userId);
  walletApproved = async (wallet: string): Promise<boolean> => !this.refused.has(wallet);
}

export interface Harness {
  app: INestApplication;
  access: FakeAccess;
  url: string;
  pool: Pool;
  chain: FakeChain;
  settings: MarketplaceSettings;
  store: TaskStore;
  /** `fetch` against the app: `h.request('/api/registry')`. */
  request: (path: string, init?: RequestInit) => Promise<Response>;
  /** A session JWT for `publicKey` (the Bearer token `/api/auth/session` issues). */
  bearer: (publicKey: string) => string;
  /** A sign-in challenge issued by this server, as `GET /api/auth/challenge` hands out (bound to `publicKey` when given). */
  challenge: (publicKey?: string) => string;
  /** Spy on the registry's `listActiveFull` (and `getRep` → 0) and answer with `tools`. */
  mockRegistry: (tools: (Partial<ToolEntry> & { handle: string })[]) => ToolEntry[];
  close: () => Promise<void>;
}

@Global()
@Module({})
class FakeGlobalsModule {
  static with(pool: Pool, access: FakeAccess) {
    return {
      module: FakeGlobalsModule,
      providers: [
        { provide: PG_POOL, useValue: pool },
        { provide: AccessService, useValue: access },
      ],
      exports: [PG_POOL, AccessService],
    };
  }
}

/** Fill in a registry entry. */
export function tool(entry: Partial<ToolEntry> & { handle: string }): ToolEntry {
  return {
    agent: Keypair.random().publicKey(),
    url: `http://pods.test/${entry.handle}`,
    capabilities: [],
    model_tier: 'budget',
    rate_stroops: 100_000,
    max_tokens: 4096,
    active: true,
    regis: 0,
    ...entry,
  };
}

/**
 * Build the app with `env` layered over `BASE_ENV`. The env stays stubbed
 * until `close()` (which also restores every `vi.spyOn`).
 */
export async function createMarketplaceApp(
  options: {
    env?: Record<string, string | undefined>;
    override?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
  } = {},
): Promise<Harness> {
  const env = { ...BASE_ENV, ...options.env };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const settings = loadMarketplaceSettings();
  const chain = new FakeChain(settings);
  const pool = memPool();
  const access = new FakeAccess();

  let builder = Test.createTestingModule({ imports: [FakeGlobalsModule.with(pool, access), MarketplaceModule] })
    .overrideProvider(MARKETPLACE_SETTINGS)
    .useValue(settings)
    .overrideProvider(StellarChain)
    .useValue(chain)
    .overrideProvider(RefundSweeperScheduler)
    .useValue({})
    .overrideProvider(EscrowKeeper)
    .useValue({})
    .overrideProvider(PaymentsKeeper)
    .useValue({})
    .overrideProvider(EscrowEventIndexer)
    .useValue({ runCycle: async () => 0 });
  if (options.override) builder = options.override(builder);
  const moduleRef = await builder.compile();
  // As main.ts builds it: raw body kept, 25 MB JSON limit, CORS exposing the x402 headers.
  const app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
  app.useBodyParser('json', { limit: '25mb' });
  app.useBodyParser('urlencoded', { limit: '25mb', extended: true });
  app.enableCors({
    origin: ['http://localhost:3002'],
    credentials: true,
    exposedHeaders: ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE'],
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const url = `http://127.0.0.1:${address.port}`;
  app.get(RateLimiter).reset();
  app.get(PmService).reset();
  app.get(StellarHealth).reset();

  return {
    app,
    access,
    url,
    pool,
    chain,
    settings,
    store: app.get(TaskStore),
    request: (path, init) => globalThis.fetch(`${url}${path}`, init),
    bearer: (publicKey) => app.get<SessionTokens>(SESSION_TOKENS).issue(publicKey).token,
    challenge: (publicKey = '') => app.get(WalletAuthService).challenges.issue(publicKey, 'message'),
    mockRegistry: (tools) => {
      const entries = tools.map((t) => tool(t));
      vi.spyOn(app.get(ToolRegistry), 'listActiveFull').mockResolvedValue(entries);
      vi.spyOn(app.get(ToolRegistry), 'getRep').mockResolvedValue(0);
      return entries;
    },
    close: async () => {
      await app.close();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    },
  };
}

/** POST JSON helper. */
export function postJson(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

/** An `X-Wallet-Auth` header value: a SEP-53 signature of `challenge` by `keypair`. */
export function walletAuthHeader(keypair: Keypair, challenge: string): string {
  const signature = Buffer.from(keypair.sign(sep53Digest(challenge))).toString('base64');
  return Buffer.from(JSON.stringify({ publicKey: keypair.publicKey(), challenge, signature })).toString('base64');
}

/** Read an SSE body into its `data:` events. */
export async function sseEvents(resp: Response): Promise<Record<string, unknown>[]> {
  const text = await resp.text();
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: '))
    .map((block) => JSON.parse(block.slice('data: '.length)) as Record<string, unknown>);
}
