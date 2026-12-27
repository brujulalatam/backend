import { AccessService, type Person } from '@brujula/code-review';
import { PG_POOL } from '@brujula/database';
import { type Answer, ApiHttpModule, type OperationEntry, setUpApi } from '@brujula/http';
import { Global, Module } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import { Keypair } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import { type Mock, vi } from 'vitest';
import { AccessModule } from '@/access/access.module';
import { apiOptions } from '@/config';
import { SESSION_TOKENS, type SessionTokens } from '@/marketplace/auth/session-tokens';
import { loadMarketplaceSettings, MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { EscrowKeeper } from '@/marketplace/escrow-v2/escrow-keeper';
import { EscrowEventIndexer } from '@/marketplace/escrow-v2/event-indexer';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { RefundSweeperScheduler } from '@/marketplace/refunds/refund-sweeper.scheduler';
import { StellarChain } from '@/marketplace/stellar/chain';
import { type ToolEntry, ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { TaskStore } from '@/marketplace/store/task-store';
import { PaymentsKeeper } from '@/marketplace/trustless-work/payments.keeper';
import { API_MODULES } from '@/modules/api-modules';
import { OperationsRecorder } from '@/modules/operations/operations.recorder';
import type { StreamEvent } from '@/modules/shared/event-stream';
import { memPool } from '@test/support/db';

/**
 * The real API on an in-memory Postgres, with every network edge faked. Every answer is checked against its
 * documentation, so a test fails when an endpoint answers something it does not document.
 *
 * - `chain.http` answers `fetch` (Horizon, the x402 facilitator, Friendbot, mcp-meta, the LLM). An address
 *   without an answer fails like a host that is down.
 * - `chain.rpcStub` and `chain.horizonStub` stand in for the Soroban RPC and Horizon clients.
 * - Nothing runs on its own: no keepers, no indexer, no refund sweeper.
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
 * The people and their wallets, which the API gets from the code review module. Wallets are approved unless listed
 * in `refused`; `person` knows the GitHub sessions `signIn` handed out.
 */
export class FakeAccess {
  readonly refused = new Set<string>();
  readonly linked = new Map<string, { userId: number; linkedAt: Date }>();
  readonly admins = new Set<number>();
  private readonly people = new Map<string, Person>();

  /** A GitHub session token for a person with this standing. */
  signIn(id: number, status: Person['status'] = 'approved'): string {
    const token = `github-${id}-${status}`;
    const user = { id, login: `user${id}`, name: null, avatarUrl: '' };
    this.people.set(token, { user, status, session: { id: token, user, githubToken: 'gho_test' } as unknown as Person['session'] });
    return token;
  }

  /** The same, for an administrator. */
  signInAdmin(id = 1): string {
    this.admins.add(id);
    return this.signIn(id);
  }

  person = async (token: string | null | undefined): Promise<Person | null> => this.people.get(token ?? '') ?? null;
  isAdmin = (userId: number): boolean => this.admins.has(userId);
  linkWallet = async (userId: number, wallet: string): Promise<void> => void this.linked.set(wallet, { userId, linkedAt: new Date() });
  walletApproved = async (wallet: string): Promise<boolean> => !this.refused.has(wallet);
  wallets = async (userId: number) =>
    [...this.linked].filter(([, link]) => link.userId === userId).map(([wallet, { linkedAt }]) => ({ wallet, linkedAt }));
  unlinkWallet = async (userId: number, wallet: string): Promise<boolean> => this.linked.get(wallet)?.userId === userId && this.linked.delete(wallet);
}

export interface CallOptions {
  /** Signs the call in with this wallet. */
  wallet?: string;
  /** Any other token: a person's, or one that is not valid. */
  token?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

/** An answer of the API. `data` is `any` so a test can read into it; its form is checked by `checkAnswers`. */
export interface Answered {
  status: number;
  code: string;
  message: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
  headers: Headers;
}

export interface Harness {
  app: NestExpressApplication;
  access: FakeAccess;
  url: string;
  pool: Pool;
  chain: FakeChain;
  settings: MarketplaceSettings;
  store: TaskStore;
  /** What was written to the record of operations. */
  operations: OperationEntry[];
  /** `h.call('GET /payments', { wallet })`: an endpoint of `/api/v2`, with its answer read. */
  call: (route: string, options?: CallOptions) => Promise<Answered>;
  /** The same, for what answers with events. */
  events: (route: string, options?: CallOptions) => Promise<StreamEvent[]>;
  /** The same, without reading the answer. */
  send: (route: string, options?: CallOptions) => Promise<Response>;
  /** The session token of a wallet. */
  tokenOf: (wallet: string) => string;
  /** The agents of the registry, for this test. */
  mockRegistry: (tools: (Partial<ToolEntry> & { handle: string })[]) => ToolEntry[];
  close: () => Promise<void>;
}

@Global()
@Module({})
class FakesModule {
  static with(pool: Pool, access: FakeAccess) {
    return {
      module: FakesModule,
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

export interface ApiSetup {
  env?: Record<string, string | undefined>;
  pool?: Pool;
  override?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
}

/** The API with `env` over `BASE_ENV`. The environment stays until `close()`, which also restores every spy. */
export async function createApi({ env, pool = memPool(), override = (builder) => builder }: ApiSetup = {}): Promise<Harness> {
  for (const [key, value] of Object.entries({ ...BASE_ENV, ...env })) vi.stubEnv(key, value);
  const settings = loadMarketplaceSettings();
  const chain = new FakeChain(settings);
  const access = new FakeAccess();
  const operations: OperationEntry[] = [];
  const options = apiOptions({ publicUrl: 'https://api.test', allowedOrigins: ['https://app.test'], clientIpHeader: 'x-real-ip' });

  const builder = Test.createTestingModule({
    imports: [FakesModule.with(pool, access), ApiHttpModule.forRoot({ ...options, checkAnswers: true }), MarketplaceModule, AccessModule, ...API_MODULES],
  })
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
    .useValue({ runCycle: async () => 0 })
    .overrideProvider(OperationsRecorder)
    .useValue({ record: (entry: OperationEntry) => void operations.push(entry) });
  const moduleRef = await override(builder).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true, logger: process.env.API_TEST_LOG ? ['error'] : false });
  setUpApi(app);
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };
  const url = `http://127.0.0.1:${port}`;
  const tokenOf = (wallet: string) => app.get<SessionTokens>(SESSION_TOKENS).issue(wallet).token;
  let caller = 0;

  const send = (route: string, { wallet, token = wallet && tokenOf(wallet), headers, body }: CallOptions = {}) => {
    const [method, path] = route.split(' ') as [string, string];
    return globalThis.fetch(`${url}/api/v2${path}`, {
      method,
      headers: {
        // Each call comes from another address, so the limits only show up in the tests about them.
        'x-real-ip': `10.0.${(caller >> 8) & 255}.${caller++ & 255}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  return {
    app,
    access,
    url,
    pool,
    chain,
    settings,
    operations,
    store: app.get(TaskStore),
    send,
    call: async (route, options) => {
      const response = await send(route, options);
      return { ...((await response.json()) as Answer<unknown>), status: response.status, headers: response.headers };
    },
    events: async (route, options) => {
      const text = await (await send(route, options)).text();
      return text.split('\n\n').filter(Boolean).map((block) => JSON.parse(block.replace(/^data: /, '')) as StreamEvent);
    },
    tokenOf,
    mockRegistry: (tools) => {
      const entries = tools.map((entry) => tool(entry));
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

/** A Stellar address nobody else has. */
export const newWallet = (): string => Keypair.random().publicKey();
