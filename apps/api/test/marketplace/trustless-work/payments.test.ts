import { Keypair, scValToNative, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { ScVal } from '@/marketplace/stellar/soroban';
import { ContractsV2 } from '@/marketplace/stellar/v2/contracts-v2';
import type { EscrowRecord } from '@/marketplace/trustless-work/escrow-state';
import { PaymentsKeeper } from '@/marketplace/trustless-work/payments.keeper';
import { PaymentsService } from '@/marketplace/trustless-work/payments.service';
import { PaymentsStore } from '@/marketplace/trustless-work/payments.store';
import { createMarketplaceApp, type Harness } from '@test/marketplace/support/app';
import { API_KEY, escrowScVal, FakeTrustlessWork, net, WASM_HASH } from '@test/marketplace/trustless-work/fake-trustless-work';

// Waits between retries and polls add nothing here.
vi.mock('@/marketplace/common/py', async (original) => ({
  ...(await original<typeof import('@/marketplace/common/py')>()),
  sleep: () => new Promise((resolve) => setImmediate(resolve)),
}));

const HANDLE = 'research-agent';
const PRICE = 1_000_000n; // 0.1 USDC
const OUTPUT = `# Report\n\n${'A useful finding about the market, with its source. '.repeat(12)}`;

const client = Keypair.random();
const provider = Keypair.random();
const payout = Keypair.random();
const resolver = Keypair.random();
const platform = Keypair.random();

const ENV = {
  TRUSTLESS_WORK_API_KEY: API_KEY,
  TRUSTLESS_WORK_PLATFORM_ADDRESS: platform.publicKey(),
  TRUSTLESS_WORK_RESOLVER_SECRET_KEY: resolver.secret(),
  AGENT_DELIVERY_SECRETS: JSON.stringify({ [HANDLE]: provider.secret() }),
};

let h: Harness;
let tw: FakeTrustlessWork;
let agent: Mock;

async function setup(env: Record<string, string | undefined> = {}): Promise<void> {
  h = await createMarketplaceApp({ env: { ...ENV, ...env } });
  h.app.get(PaymentsService).confirmation = { sent: 1, refused: 0.05 };
  tw = new FakeTrustlessWork(h);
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
  // pg-mem does not round-trip BYTEA; payments-store.pg.test.ts covers the real thing.
  const zips = new Map<string, Buffer>();
  vi.spyOn(h.app.get(PaymentsStore), 'saveDeliverable').mockImplementation(async (id, zip) => void zips.set(id, zip));
  vi.spyOn(h.app.get(PaymentsStore), 'deliverable').mockImplementation(async (id) => zips.get(id) ?? null);
  agent = vi.fn(async () => ({ task_id: 't', context_id: null, status: 'completed', output: OUTPUT, raw: {} }));
  vi.spyOn(h.app.get(McpClient), 'sendA2aMessage').mockImplementation(agent as never);
}

beforeEach(() => setup());
afterEach(() => h.close());

/** JSON as the API sent it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type View = Record<string, any>;

async function call(path: string, body?: unknown, signer: Keypair | string = client): Promise<{ status: number; body: View; text: string }> {
  const token = typeof signer === 'string' ? signer : h.bearer(signer.publicKey());
  const response = await h.request(`/api/payments${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: View = {};
  try {
    parsed = JSON.parse(text) as View;
  } catch {
    // An event stream.
  }
  return { status: response.status, body: parsed, text };
}

function sign(unsigned: string, signer = client): string {
  const tx = TransactionBuilder.fromXDR(unsigned, h.settings.stellar.passphrase);
  tx.sign(signer);
  return tx.toXDR();
}

async function step(id: string, name: string, extra: object = {}): Promise<View> {
  const built = await call(`/${id}/transactions`, { step: name, ...extra });
  expect(built.status, built.text).toBe(200);
  const sent = await call(`/${id}/submit`, { signed_xdr: sign(built.body.unsigned_xdr) });
  expect(sent.status, sent.text).toBe(200);
  return sent.body;
}

async function create(): Promise<string> {
  const created = await call('', { agent: HANDLE, task: 'Compare three payment providers' });
  expect(created.status, created.text).toBe(200);
  return created.body.id as string;
}

async function funded(): Promise<string> {
  const id = await create();
  await step(id, 'deploy');
  await step(id, 'fund');
  return id;
}

/** The last event of the run. */
async function execute(id: string): Promise<View> {
  const { status, text } = await call(`/${id}/execute`, {});
  expect(status, text).toBe(200);
  const events = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as View);
  const last = events.at(-1)!;
  expect(last.type).toBe('complete');
  return last.data as View;
}

const keeper = () =>
  new PaymentsKeeper(h.app.get(PaymentsService), h.app.get(PaymentsStore), h.access as never, h.settings).runCycle();

describe('a payment from hiring to payout', () => {
  it('is deployed, funded, delivered, approved and released with the client signing four times', async () => {
    const id = await create();
    expect((await call(`/${id}`)).body).toMatchObject({ status: 'draft', amount_usdc: '0.1', contract_id: null });

    const deployed = await step(id, 'deploy');
    expect(deployed.status).toBe('deployed');
    expect(tw.contracts.get(deployed.contract_id)!.escrow).toMatchObject({
      engagement_id: id,
      amount: PRICE,
      platform_fee: 0,
      roles: {
        approver: client.publicKey(),
        release_signer: client.publicKey(),
        service_provider: provider.publicKey(),
        receiver: payout.publicKey(),
        dispute_resolver: resolver.publicKey(),
        platform: platform.publicKey(),
      },
    });

    const paid = await step(id, 'fund');
    expect(paid.status).toBe('funded');
    expect(paid.deadline - paid.funded_at).toBe(3600);
    expect(tw.balances.get(client.publicKey())).toBe(9_000_000n);

    const delivered = await execute(id);
    expect(delivered).toMatchObject({ status: 'delivered', work: 'delivered', output: OUTPUT });
    expect(tw.contracts.get(deployed.contract_id)!.escrow.milestones[0]!.evidence).toBe(delivered.evidence_hash);
    const evidence = await call(`/${id}/evidence`);
    expect(evidence.body.verification.checks.filter((check: View) => !check.passed)).toEqual([]);

    expect((await step(id, 'approve')).status).toBe('approved');
    const released = await step(id, 'release');
    expect(released).toMatchObject({ status: 'released', outcome: 'paid' });
    expect(tw.balances.get(payout.publicKey())).toBe(net(PRICE));
    expect(released.transactions.map((tx: View) => tx.step)).toEqual(['deploy', 'fund', 'deliver', 'approve', 'release']);
    // The server signed the delivery and nothing else.
    expect(tw.sent.filter((entry) => !entry.endsWith(client.publicKey()))).toEqual([`change_milestone_status:${provider.publicKey()}`]);
  });

  it('never publishes the job text on Stellar', async () => {
    const { contract_id: contractId } = await step(await create(), 'deploy');
    const { escrow } = tw.contracts.get(contractId)!;
    expect(JSON.stringify([escrow.title, escrow.description, escrow.milestones])).not.toContain('payment providers');
  });

  it('runs the agent once', async () => {
    const id = await funded();
    await execute(id);
    const again = await call(`/${id}/execute`, {});
    expect(again.status).toBe(409);
    expect(agent).toHaveBeenCalledTimes(1);
  });

  it('keeps what the agents are writing out of the stream', async () => {
    await h.close();
    await setup({ AGENT_DELIVERY_SECRETS: JSON.stringify({ 'adr-debate': provider.secret() }) });
    vi.spyOn(h.app.get(McpClient), 'streamA2aMessage').mockImplementation(async function* () {
      // mcp-meta sends the progress of every running job to every listener.
      yield { event: 'progress', data: { content: "somebody else's draft" } };
      yield { event: 'result', data: { artifacts: [{ parts: [{ text: OUTPUT }] }] } };
    } as never);
    const id = (await call('', { agent: 'adr-debate', task: 'Postgres or Mongo' })).body.id as string;
    await step(id, 'deploy');
    await step(id, 'fund');
    const { text } = await call(`/${id}/execute`, {});
    expect(text).not.toContain('draft');
    const events = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as View);
    expect(events.map(({ type, data }) => (type === 'log' ? data.stage : type))).toEqual(['working', 'recording', 'complete']);
  });

  it('refuses a step out of order', async () => {
    const id = await create();
    const early = await call(`/${id}/transactions`, { step: 'fund' });
    expect(early.status).toBe(409);
    expect(early.body.detail.code).toBe('wrong_state');
    await step(id, 'deploy');
    await step(id, 'fund');
    // A second deposit would be locked in the contract.
    expect((await call(`/${id}/transactions`, { step: 'fund' })).status).toBe(409);
    expect((await call(`/${id}/transactions`, { step: 'approve' })).status).toBe(409);
  });
});

describe('what a client sends twice', () => {
  const build = async (id: string, name: string) => sign((await call(`/${id}/transactions`, { step: name })).body.unsigned_xdr);

  it('relays one deposit, even when two were prepared', async () => {
    const id = await create();
    await step(id, 'deploy');
    const [first, second] = [await build(id, 'fund'), await build(id, 'fund')];
    expect((await call(`/${id}/submit`, { signed_xdr: first })).body.status).toBe('funded');
    const again = await call(`/${id}/submit`, { signed_xdr: second });
    expect(again.status).toBe(409);
    expect(again.body.detail.code).toBe('wrong_state');
    expect(tw.balances.get(client.publicKey())).toBe(9_000_000n);
  });

  it('relays one deposit when both arrive at once', async () => {
    const id = await create();
    await step(id, 'deploy');
    const both = [await build(id, 'fund'), await build(id, 'fund')];
    const answers = await Promise.all(both.map((signed) => call(`/${id}/submit`, { signed_xdr: signed })));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(tw.balances.get(client.publicKey())).toBe(9_000_000n);
  });

  it('delivers while the client sends an old deposit over and over', async () => {
    const id = await create();
    await step(id, 'deploy');
    const [first, old] = [await build(id, 'fund'), await build(id, 'fund')];
    await call(`/${id}/submit`, { signed_xdr: first });
    let working = true;
    const answers = new Set<string>();
    const flood = (async () => {
      for (let i = 0; working && i < 15; i++) answers.add((await call(`/${id}/submit`, { signed_xdr: old })).body.detail.code as string);
    })();
    expect(await execute(id)).toMatchObject({ status: 'delivered' });
    working = false;
    await flood;
    expect([...answers]).toEqual(['wrong_state']);
  });

  it('makes a delivery wait for its turn instead of failing', async () => {
    const id = await funded();
    const payments = h.app.get(PaymentsService) as unknown as { exclusive(id: string, action: () => Promise<void>): Promise<void> };
    let free = () => {};
    const first = payments.exclusive(id, () => new Promise((_, reject) => (free = () => reject(new Error('the one before failed')))));
    const delivery = execute(id);
    await vi.waitFor(() => expect(agent).toHaveBeenCalled());
    free();
    await expect(first).rejects.toThrow('the one before failed');
    expect(await delivery).toMatchObject({ status: 'delivered' });
  });

  it('answers with the payment when the same transaction comes again', async () => {
    const id = await create();
    await step(id, 'deploy');
    const signed = await build(id, 'fund');
    await call(`/${id}/submit`, { signed_xdr: signed });
    expect((await call(`/${id}/submit`, { signed_xdr: signed })).body.status).toBe('funded');
    // The same, when the server never learned that it landed.
    await h.app.get(PaymentsStore).markTx((await h.app.get(PaymentsStore).txs(id)).find((tx) => tx.step === 'fund' && tx.status === 'success')!.hash, 'built' as never);
    expect((await call(`/${id}/submit`, { signed_xdr: signed })).body.status).toBe('funded');
    expect(tw.balances.get(client.publicKey())).toBe(9_000_000n);
  });
});

describe('money back without the client doing anything', () => {
  it.each([
    ['the agent throws', () => agent.mockRejectedValue(new Error('pod down'))],
    ['the agent answers nothing', () => agent.mockResolvedValue({ output: null, status: 'failed' })],
    ['the agent answers an error message', () => agent.mockResolvedValue({ output: 'Error: no model available', status: 'completed' })],
  ])('when %s', async (_name, fail) => {
    fail();
    const id = await funded();
    const result = await execute(id);
    expect(result).toMatchObject({ status: 'resolved', outcome: 'refunded', output: null, dispute: { kind: 'agent_failed' } });
    expect(tw.balances.get(client.publicKey())).toBe(9_000_000n + net(PRICE));
    expect(tw.balances.get(payout.publicKey())).toBe(0n);
  });

  it('when the deadline passes', async () => {
    const id = await funded();
    expect(await keeper()).toEqual({});
    await h.app.get(PaymentsStore).update(id, { deadline: 1 });
    expect(await keeper()).toEqual({ [id]: 'refunded' });
    expect((await call(`/${id}`)).body).toMatchObject({ outcome: 'refunded', dispute: { kind: 'deadline' } });
    expect((await call(`/${id}/execute`, {})).status).toBe(409);
  });

  it('when the refund was cut short after opening the dispute', async () => {
    agent.mockResolvedValue({ output: null, status: 'failed' });
    tw.down.add('resolve_dispute');
    const id = await funded();
    expect((await call(`/${id}/execute`, {})).status).toBe(200);
    expect((await call(`/${id}`)).body.status).toBe('disputed');
    tw.down.clear();
    expect(await keeper()).toEqual({ [id]: 'refunded' });
  });

  it('and opens no dispute it cannot resolve', async () => {
    const id = await funded();
    await h.app.get(PaymentsStore).update(id, { deadline: 1 });
    vi.stubEnv('TRUSTLESS_WORK_RESOLVER_SECRET_KEY', Keypair.random().secret());
    expect(await keeper()).toEqual({});
    expect((await call(`/${id}`)).body.status).toBe('funded');
    vi.stubEnv('TRUSTLESS_WORK_RESOLVER_SECRET_KEY', resolver.secret());
    expect(await keeper()).toEqual({ [id]: 'refunded' });
    vi.unstubAllEnvs();
  });

  it('but never after the delivery is on the contract', async () => {
    const id = await funded();
    await execute(id);
    await h.app.get(PaymentsStore).update(id, { deadline: 1 });
    expect(await keeper()).toEqual({});
    const service = h.app.get(PaymentsService);
    expect((await service.settle(id, 'deadline', (balance) => balance)).status).toBe('delivered');
  });
});

describe('the keeper', () => {
  it('works on the payment as it is now, not as its list had it', async () => {
    const id = await funded();
    const store = h.app.get(PaymentsStore);
    const listed = (await store.get(id))!;
    // The run fails while the keeper is busy with other payments, and the refund is cut short.
    agent.mockResolvedValue({ output: null, status: 'failed' });
    tw.down.add('resolve_dispute');
    await call(`/${id}/execute`, {});
    tw.down.clear();
    expect(await h.app.get(PaymentsService).advance(listed, async () => true)).toBe('refunded');
    expect(await store.get(id)).toMatchObject({ dispute_kind: 'agent_failed', funded_at: listed.funded_at });
  });

  it('starts the agent when the client paid and left', async () => {
    const id = await funded();
    await h.app.get(PaymentsStore).update(id, { funded_at: 1 });
    expect(await keeper()).toEqual({ [id]: 'started' });
    await vi.waitFor(async () => expect((await call(`/${id}`)).body.status).toBe('delivered'));
  });

  it('does not run an agent for a wallet that lost its access', async () => {
    const id = await funded();
    await h.app.get(PaymentsStore).update(id, { funded_at: 1 });
    h.access.refused.add(client.publicKey());
    expect(await keeper()).toEqual({});
    expect(agent).not.toHaveBeenCalled();
  });

  it('finishes a delivery Stellar did not take the first time', async () => {
    const id = await funded();
    const store = h.app.get(PaymentsStore);
    await store.update(id, { work: 'running', output: OUTPUT, evidence_hash: 'ab'.repeat(32), evidence_json: '{}' });
    expect(await keeper()).toEqual({ [id]: 'delivered' });
  });

  it('leaves a silent client alone unless paying after the review is on', async () => {
    const id = await funded();
    await execute(id);
    await h.app.get(PaymentsStore).update(id, { delivered_at: 1 });
    expect(await keeper()).toEqual({});
    // It takes nobody's turn: refunds go first however many clients never answer.
    expect(await h.app.get(PaymentsStore).dueForKeeper(0, 10, false)).toEqual([]);
    expect((await call(`/${id}`)).body.review_ends_at).toBeNull();
    h.settings.trustlessWork.releaseAfterReview = true;
    expect(await keeper()).toEqual({ [id]: 'paid' });
    expect(tw.balances.get(payout.publicKey())).toBe(net(PRICE));
    expect((await call(`/${id}`)).body).toMatchObject({ outcome: 'paid', dispute: { kind: 'review_elapsed' } });
  });
});

describe('disputes', () => {
  const reason = 'The report compares two providers, not three';

  async function disputed(): Promise<string> {
    const id = await funded();
    await execute(id);
    const view = await step(id, 'dispute', { reason });
    expect(view).toMatchObject({ status: 'disputed', dispute: { kind: 'quality', reason } });
    return id;
  }

  it('wait for an admin, who splits the payment', async () => {
    const id = await disputed();
    expect(await keeper()).toEqual({});
    h.access.admins.add(7);
    const admin = h.access.signIn(7);
    expect((await call('/disputes', undefined, admin)).body.payments.map((payment: View) => payment.id)).toEqual([id]);
    const decided = await call(`/${id}/decision`, { client_amount_usdc: '0.04', note: 'Two of three were covered' }, admin);
    expect(decided.status, decided.text).toBe(200);
    expect(decided.body).toMatchObject({ outcome: 'split', client_amount_usdc: '0.04', dispute: { note: 'Two of three were covered' } });
    expect(tw.balances.get(client.publicKey())).toBe(9_000_000n + net(400_000n));
    expect(tw.balances.get(payout.publicKey())).toBe(net(600_000n));
    expect((await call('/disputes', undefined, admin)).body.payments).toEqual([]);
  });

  it.each([
    ['0.1', 'refunded'],
    ['0', 'paid'],
  ])('can give %s back: %s', async (amount, outcome) => {
    const id = await disputed();
    h.access.admins.add(7);
    const decided = await call(`/${id}/decision`, { client_amount_usdc: amount, note: 'Reviewed' }, h.access.signIn(7));
    expect(decided.body.outcome).toBe(outcome);
  });

  it('are closed to everyone else, and to amounts the payment does not hold', async () => {
    const id = await disputed();
    const body = { client_amount_usdc: '0.1', note: 'Mine' };
    expect((await call('/disputes', undefined, h.access.signIn(8))).status).toBe(403);
    expect((await call(`/${id}/decision`, body, h.access.signIn(8))).status).toBe(403);
    expect((await call(`/${id}/decision`, body)).status).toBe(401);
    h.access.admins.add(7);
    expect((await call(`/${id}/decision`, { ...body, client_amount_usdc: '5' }, h.access.signIn(7))).status).toBe(400);
  });

  it('need a reason', async () => {
    const id = await funded();
    await execute(id);
    const built = await call(`/${id}/transactions`, { step: 'dispute', reason: 'bad' });
    expect(built.body.detail.code).toBe('reason_required');
  });

  it('opened by the client on the contract are never taken for the server\'s own', async () => {
    const id = await funded();
    const { contract_id: contractId } = (await call(`/${id}`)).body;
    // The server was about to refund, and the client's dispute landed first.
    await h.app.get(PaymentsStore).update(id, { dispute_kind: 'review_elapsed' });
    tw.disputeDirectly(contractId);
    expect(await keeper()).toEqual({});
    expect((await call(`/${id}`)).body).toMatchObject({ status: 'disputed', dispute: { kind: 'quality' } });
  });
});

describe('what Trustless Work answers is checked before anyone signs', () => {
  const stranger = Keypair.random().publicKey();

  it('refuses a deploy that pays somebody else', async () => {
    const id = await create();
    tw.tamper = (request) => {
      const text = Buffer.from(request.args[4]!.toXDR());
      // Swap the agent's payout account for another one inside the encoded escrow.
      const swapped = replaceBytes(text, Keypair.fromPublicKey(payout.publicKey()).rawPublicKey(), Keypair.fromPublicKey(stranger).rawPublicKey());
      request.args[4] = xdr.ScVal.fromXDR(swapped);
    };
    const built = await call(`/${id}/transactions`, { step: 'deploy' });
    expect(built.status).toBe(502);
    expect(built.body.detail).toMatchObject({ code: 'unexpected_transaction' });
    expect(built.body.detail.message).toContain('receiver');
  });

  it.each([
    ['evidence', { evidence: 'ab'.repeat(32) }],
    ['the delivered status', { status: 'delivered' }],
  ])('refuses a contract created with %s before any delivery', async (_, milestone) => {
    const id = await create();
    tw.tamper = (request) => {
      const escrow = scValToNative(request.args[4]!) as EscrowRecord[];
      Object.assign(escrow[0]!.milestones[0]!, milestone);
      request.args[4] = ScVal.vec([escrowScVal(escrow[0]!)]);
    };
    const built = await call(`/${id}/transactions`, { step: 'deploy' });
    expect(built.body.detail).toMatchObject({ code: 'unexpected_transaction' });
    expect(built.body.detail.message).toContain('a delivery nobody made');
  });

  it('refuses a deposit that authorises another transfer', async () => {
    const id = await create();
    await step(id, 'deploy');
    tw.tamper = (request) => {
      if (request.transfer) request.transfer[1] = ScVal.address(stranger);
    };
    const built = await call(`/${id}/transactions`, { step: 'fund' });
    expect(built.body.detail.code).toBe('unexpected_transaction');
  });

  it('refuses a call to another function or contract', async () => {
    const id = await funded();
    await execute(id);
    tw.tamper = (request) => void (request.fn = 'release_funds');
    expect((await call(`/${id}/transactions`, { step: 'approve' })).body.detail.code).toBe('unexpected_transaction');
    tw.tamper = (request) => void (request.contract = h.settings.trustlessWork.usdcContract);
    expect((await call(`/${id}/transactions`, { step: 'approve' })).body.detail.code).toBe('unexpected_transaction');
  });

  it('never signs a split that is not the decided one', async () => {
    agent.mockResolvedValue({ output: null, status: 'failed' });
    const id = await funded();
    tw.tamper = (request) => {
      if (request.fn !== 'resolve_dispute') return;
      request.args[2] = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: ScVal.address(stranger), val: ScVal.i128(PRICE) })]);
    };
    await call(`/${id}/execute`, {});
    expect((await call(`/${id}`)).body.status).toBe('disputed');
    expect(tw.balances.has(stranger)).toBe(false);
  });

  it('refuses contract code that is not on the list, when there is one', async () => {
    const id = await create();
    h.settings.trustlessWork.wasmHashes = ['ff'.repeat(32)];
    expect((await call(`/${id}/transactions`, { step: 'deploy' })).body.detail.message).toContain('unknown contract code');
    h.settings.trustlessWork.wasmHashes = [WASM_HASH.toString('hex')];
    expect((await call(`/${id}/transactions`, { step: 'deploy' })).status).toBe(200);
  });

  it('never asks for the deposit when the contract runs other code than the deploy said', async () => {
    h.settings.trustlessWork.wasmHashes = [WASM_HASH.toString('hex')];
    tw.code = Buffer.alloc(32, 1);
    const id = await create();
    const built = await call(`/${id}/transactions`, { step: 'deploy' });
    const sent = await call(`/${id}/submit`, { signed_xdr: sign(built.body.unsigned_xdr) });
    expect(sent.body.detail).toMatchObject({ code: 'terms_changed' });
    expect((await call(`/${id}/transactions`, { step: 'fund' })).body.detail.code).toBe('terms_changed');

    tw.code = WASM_HASH;
    expect((await call(`/${id}/transactions`, { step: 'fund' })).status).toBe(200);
  });

  it('waits for a node that has not seen the new contract yet', async () => {
    h.settings.trustlessWork.wasmHashes = [WASM_HASH.toString('hex')];
    h.chain.rpcStub.getLedgerEntries.mockResolvedValueOnce({ latestLedger: 1, entries: [] });
    expect((await step(await create(), 'deploy')).status).toBe('deployed');
  });

  it('needs to know the code before it takes real money', () => {
    const payments = h.app.get(PaymentsService);
    h.settings.stellar.network = 'public';
    expect(payments.enabled()).toBe(false);
    h.settings.trustlessWork.wasmHashes = [WASM_HASH.toString('hex')];
    expect(payments.enabled()).toBe(true);
  });
});

describe('who can do what', () => {
  it('only relays transactions prepared for that payment', async () => {
    const [mine, other] = [await create(), await create()];
    const built = await call(`/${other}/transactions`, { step: 'deploy' });
    const signed = sign(built.body.unsigned_xdr);
    const crossed = await call(`/${mine}/submit`, { signed_xdr: signed });
    expect(crossed.body.detail.code).toBe('unknown_transaction');
    expect((await call(`/${other}/submit`, { signed_xdr: built.body.unsigned_xdr })).body.detail.code).toBe('not_signed');
    expect((await call(`/${other}/submit`, { signed_xdr: 'AAAA' })).body.detail.code).toBe('unknown_transaction');
    expect((await call(`/${other}/submit`, { signed_xdr: sign(built.body.unsigned_xdr, Keypair.random()) })).status).toBe(502);
    expect(tw.sent).toEqual([]);
  });

  it('shows a payment to its client only', async () => {
    const id = await create();
    const other = Keypair.random();
    expect((await call(`/${id}`, undefined, other)).status).toBe(404);
    expect((await call(`/${id}/transactions`, { step: 'deploy' }, other)).status).toBe(404);
    expect((await call('', undefined, other)).body.payments).toEqual([]);
    expect((await call('')).body.payments).toHaveLength(1);
    expect((await h.request(`/api/payments/${id}`)).status).toBe(401);
  });

  it('asks for an approved wallet, enough USDC and an agent it can deliver for', async () => {
    const task = { agent: HANDLE, task: 'Anything' };
    tw.balances.set(client.publicKey(), PRICE - 1n);
    expect((await call('', task)).body.detail.code).toBe('insufficient_usdc');
    tw.balances.set(client.publicKey(), null);
    expect((await call('', task)).body.detail.code).toBe('insufficient_usdc');
    tw.balances.set(client.publicKey(), PRICE);
    tw.balances.set(payout.publicKey(), null);
    expect((await call('', task)).body.detail.code).toBe('agent_cannot_receive');
    expect((await call('', { ...task, agent: 'unknown' })).body.detail.code).toBe('agent_unavailable');
    h.access.refused.add(client.publicKey());
    expect((await call('', task)).status).toBe(403);
  });

  it('is off, and says so, until the server is configured', async () => {
    await h.close();
    await setup({ TRUSTLESS_WORK_API_KEY: undefined });
    const config = await (await h.request('/api/payments/config')).json();
    expect(config).toMatchObject({ enabled: false, agents: [] });
    expect((await call('', { agent: HANDLE, task: 'Anything' })).body.detail.code).toBe('not_configured');
  });

  it('never tells its secrets', async () => {
    const text = await (await h.request('/api/payments/config')).text();
    expect(JSON.parse(text)).toMatchObject({ enabled: true, agents: [HANDLE], resolver: resolver.publicKey() });
    for (const secret of [API_KEY, resolver.secret(), provider.secret()]) expect(text).not.toContain(secret);
  });
});

function replaceBytes(buffer: Buffer, from: Uint8Array, to: Uint8Array): Buffer {
  const at = buffer.indexOf(Buffer.from(from));
  if (at === -1) throw new Error('bytes not found');
  const out = Buffer.from(buffer);
  Buffer.from(to).copy(out, at);
  return out;
}
