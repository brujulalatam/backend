import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { expect, type Mock, vi } from 'vitest';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { ContractsV2 } from '@/marketplace/stellar/v2/contracts-v2';
import { PaymentFlow } from '@/marketplace/trustless-work/payment-flow';
import { PaymentsKeeper } from '@/marketplace/trustless-work/payments.keeper';
import { PaymentsStore } from '@/marketplace/trustless-work/payments.store';
import type { StreamEvent } from '@/modules/shared/event-stream';
import { type Answered, type CallOptions, createApi, type Harness } from '@test/support/app';
import { skipWaits } from '@test/support/time';
import { API_KEY, FakeTrustlessWork } from '@test/support/trustless-work';

export const AGENT = 'research-agent';
/** 0.1 USDC. */
export const PRICE = 1_000_000n;
export const OUTPUT = `# Report\n\n${'A useful finding about the market, with its source. '.repeat(12)}`;

export const client = Keypair.random();
export const provider = Keypair.random();
export const payout = Keypair.random();
export const resolver = Keypair.random();
export const platform = Keypair.random();

export const PAYMENTS_ENV = {
  TRUSTLESS_WORK_API_KEY: API_KEY,
  TRUSTLESS_WORK_PLATFORM_ADDRESS: platform.publicKey(),
  TRUSTLESS_WORK_RESOLVER_SECRET_KEY: resolver.secret(),
  AGENT_DELIVERY_SECRETS: JSON.stringify({ [AGENT]: provider.secret(), 'adr-debate': provider.secret() }),
};

/** What an agent delivers nothing useful with. */
export const NOTHING = { output: null, status: 'failed' };

/** The API with a payment provider that behaves, a client with 1 USDC and an agent that works. */
export class PaymentsWorld {
  private constructor(
    readonly h: Harness,
    readonly tw: FakeTrustlessWork,
    readonly agent: Mock,
  ) {}

  static async create(env: Record<string, string | undefined> = {}): Promise<PaymentsWorld> {
    const h = await createApi({ env: { ...PAYMENTS_ENV, ...env } });
    skipWaits();
    h.app.get(PaymentFlow).confirmation = { sent: 1, refused: 0.05 };
    const tw = new FakeTrustlessWork(h);
    tw.balances.set(client.publicKey(), 10_000_000n);
    tw.balances.set(payout.publicKey(), 0n);
    vi.spyOn(h.app.get(ContractsV2), 'read').mockResolvedValue({
      owner: payout.publicKey(),
      payout: payout.publicKey(),
      delivery_key: provider.publicKey(),
      max_price: PRICE,
      arbiters: [],
      active: true,
    });
    // pg-mem does not round-trip BYTEA; payments.store.pg.test.ts covers the real thing.
    const zips = new Map<string, Buffer>();
    vi.spyOn(h.app.get(PaymentsStore), 'saveDeliverable').mockImplementation(async (id, zip) => void zips.set(id, zip));
    vi.spyOn(h.app.get(PaymentsStore), 'deliverable').mockImplementation(async (id) => zips.get(id) ?? null);
    const agent = vi.fn(async () => ({ task_id: 't', context_id: null, status: 'completed', output: OUTPUT, raw: {} }));
    vi.spyOn(h.app.get(McpClient), 'sendA2aMessage').mockImplementation(agent as never);
    return new PaymentsWorld(h, tw, agent);
  }

  get store(): PaymentsStore {
    return this.h.app.get(PaymentsStore);
  }

  get flow(): PaymentFlow {
    return this.h.app.get(PaymentFlow);
  }

  /** The client calls `/payments`. */
  call(method: string, path = '', body?: unknown, { publicKey } = { publicKey: client.publicKey() }): Promise<Answered> {
    return this.h.call(`${method} /payments${path}`, { wallet: publicKey, body });
  }

  view = async (id: string): Promise<Answered['data']> => (await this.call('GET', `/${id}`)).data;
  prepare = (id: string, step: string, extra: object = {}) => this.call('POST', `/${id}/transactions`, { step, ...extra });
  submit = (id: string, signed_xdr: string) => this.call('POST', `/${id}/submissions`, { signed_xdr });

  sign(unsigned: string, signer = client): string {
    const tx = TransactionBuilder.fromXDR(unsigned, this.h.settings.stellar.passphrase);
    tx.sign(signer);
    return tx.toXDR();
  }

  signed = async (id: string, step: string) => this.sign((await this.prepare(id, step)).data.unsigned_xdr);

  /** Prepares, signs and sends a step. The payment after it. */
  async step(id: string, name: string, extra: object = {}): Promise<Answered['data']> {
    const built = await this.prepare(id, name, extra);
    expect(built, JSON.stringify(built)).toMatchObject({ status: 200 });
    const sent = await this.submit(id, this.sign(built.data.unsigned_xdr));
    expect(sent, JSON.stringify(sent)).toMatchObject({ status: 200 });
    return sent.data;
  }

  async hire(agent = AGENT): Promise<string> {
    const created = await this.call('POST', '', { agent, task: 'Compare three payment providers' });
    expect(created, JSON.stringify(created)).toMatchObject({ status: 201 });
    return created.data.id;
  }

  async funded(agent = AGENT): Promise<string> {
    const id = await this.hire(agent);
    await this.step(id, 'deploy');
    await this.step(id, 'fund');
    return id;
  }

  events = (id: string, options: CallOptions = { wallet: client.publicKey() }): Promise<StreamEvent[]> => this.h.events(`POST /payments/${id}/execute`, options);

  /** Runs the agent. The payment after it. */
  async execute(id: string): Promise<Answered['data']> {
    const last = (await this.events(id)).at(-1)!;
    expect(last.type).toBe('complete');
    return last.data;
  }

  async delivered(): Promise<string> {
    const id = await this.funded();
    await this.execute(id);
    return id;
  }

  /** One round of the keeper: what happened to each payment that moved. */
  keep = () => new PaymentsKeeper(this.flow, this.store, this.h.access as never, this.h.settings).runCycle();

  close = () => this.h.close();
}
