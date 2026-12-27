import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContractCallError, ContractsV2 } from '@/marketplace/stellar/v2/contracts-v2';
import { EscrowV2Store } from '@/marketplace/store/escrow-v2-store';
import type { EscrowRecord } from '@/modules/escrows/escrows.interfaces';
import { A2A, agentAnswer, messageOf } from '@test/support/agents';
import { createApi, type Harness, newWallet } from '@test/support/app';

const client = newWallet();
const arbiter = newWallet();
const deliveryKey = Keypair.random();
const OUTPUT = `# Report\n\n${'Three sources, all cited, about the fees of each wallet. '.repeat(12)}`;
const TASK = 'v2-0123456789abcdef01234567';
const HASH = 'a'.repeat(64);

describe('escrows', () => {
  let h: Harness;
  /** What the escrow contract holds, by task. */
  let chain: Map<string, EscrowRecord>;

  async function setUp(env: Record<string, string | undefined> = {}): Promise<void> {
    h = await createApi({ env: { AGENT_DELIVERY_SECRETS: JSON.stringify({ writer: deliveryKey.secret(), editor: deliveryKey.secret() }), ...env } });
    chain = new Map();
    const contracts = h.app.get(ContractsV2);
    vi.spyOn(contracts, 'read').mockImplementation(async (_, fn, args) => {
      if (fn === 'terms') return { delivery_key: deliveryKey.publicKey() } as never;
      const record = chain.get(String(args?.task_id));
      if (!record) throw new ContractCallError('escrow failed', 'NotFound');
      return record as never;
    });
    vi.spyOn(contracts, 'build').mockImplementation(async (_, fn, __, source) => ({
      xdr: 'AAAA',
      contract_id: contracts.contractId('escrow'),
      function: fn,
      source,
      network_passphrase: h.settings.stellar.passphrase,
      other_signers: [],
    }));
    vi.spyOn(contracts, 'invoke').mockImplementation(async (_, __, args) => {
      const { task_id, handle, evidence_hash } = args as { task_id: string; handle: string; evidence_hash: Buffer };
      chain.get(task_id)!.payees.find((payee) => payee.handle === handle)!.evidence = evidence_hash;
      return { hash: HASH, status: 'SUCCESS', error: null };
    });
    // pg-mem does not round-trip BYTEA; escrow-v2-store.pg.test.ts covers the real thing.
    const store = h.app.get(EscrowV2Store);
    const zips = new Map<string, Buffer>();
    const [save, get] = [store.saveDelivery.bind(store), store.getDelivery.bind(store)];
    vi.spyOn(store, 'saveDelivery').mockImplementation((delivery) => {
      zips.set(delivery.handle, delivery.deliverable);
      return save(delivery);
    });
    vi.spyOn(store, 'getDelivery').mockImplementation(async (taskId, handle) => {
      const delivery = await get(taskId, handle);
      return delivery && { ...delivery, deliverable: zips.get(handle)! };
    });
  }
  beforeEach(() => setUp());
  afterEach(() => h.close());

  const fund = (taskId = TASK, handles = ['writer'], fields: Partial<EscrowRecord> = {}) =>
    void chain.set(taskId, {
      client,
      arbiter,
      amount: 20_000_000n,
      payees: handles.map((handle) => ({ handle, owner: client, payout: client, amount: 20_000_000n / BigInt(handles.length), evidence: null })),
      deadline: BigInt(Math.trunc(Date.now() / 1000) + 600),
      review_window: 3600n,
      funded_at: 1_790_000_000n,
      submitted_at: 0n,
      disputed_at: 0n,
      closed_at: 0n,
      status: { tag: 'Funded', values: undefined },
      ...fields,
    });

  /** Asked for here and funded. */
  async function funded(handles = ['writer']): Promise<void> {
    await h.app.get(EscrowV2Store).saveJob({ task_id: TASK, client, task_text: 'Compare three wallets', handles });
    fund(TASK, handles);
  }

  it('publishes what a browser checks a transaction against, never the private node', async () => {
    const keyed = 'https://user:secret@rpc.provider.example/v1/secret-key?apikey=secret';
    expect((await h.call('GET /escrows/config')).data).toMatchObject({
      network: 'testnet',
      escrow_contract: h.settings.escrowV2.escrowContractId,
      registry_contract: h.settings.escrowV2.registryContractId,
      wasm_hashes: { escrow: expect.stringMatching(/^[0-9a-f]{64}$/), registry: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    await h.close();
    await setUp({ STELLAR_RPC_URL: keyed });
    const { data } = await h.call('GET /escrows/config');
    expect(data.rpc_url).toBe('https://soroban-testnet.stellar.org');
    expect(JSON.stringify(data)).not.toContain('secret');
    await h.close();
    await setUp({ STELLAR_RPC_URL: keyed, PUBLIC_STELLAR_RPC_URL: 'https://rpc.example' });
    expect((await h.call('GET /escrows/config')).data.rpc_url).toBe('https://rpc.example');
  });

  it('prepares one, and keeps what was asked', async () => {
    const body = { task: 'Compare three wallets', shares: [{ agent: 'writer', amount_usdc: '1.5' }, { agent: 'editor', amount_usdc: '0.5' }], arbiter };
    const created = await h.call('POST /escrows', { wallet: client, body });
    expect(created).toMatchObject({ status: 201, data: { function: 'create_escrow', source: client, amount_usdc: '2', review_window_seconds: 86_400 } });
    const { task_id } = created.data;
    expect((await h.call(`GET /escrows/${task_id}`)).data).toMatchObject({ escrow: null, read_from: null, job: { status: 'awaiting_funding' }, deliveries: [], events: [] });

    vi.spyOn(h.app.get(ContractsV2), 'build').mockRejectedValue(new ContractCallError('create_escrow would fail', 'ArbiterNotAccepted'));
    expect(await h.call('POST /escrows', { wallet: client, body })).toMatchObject({ status: 409, code: 'contract_refused', data: { reason: 'ArbiterNotAccepted' } });
  });

  it('reads one from the contract, or from its events once the network archived it', async () => {
    fund();
    expect((await h.call(`GET /escrows/${TASK}`)).data).toMatchObject({
      read_from: 'contract',
      job: null,
      escrow: { client, amount_usdc: '2', status: 'Funded', submitted_at: null, shares: [{ agent: 'writer', amount_usdc: '2', evidence_hash: null }] },
    });
    await h.app.get(EscrowV2Store).saveState({
      task_id: 'v2-archived',
      client,
      arbiter,
      amount: '15000000',
      status: 'Released',
      deadline: 1_790_000_600,
      review_window: 3600,
      funded_at: 1_790_000_000,
      submitted_at: 1_790_000_300,
      disputed_at: 0,
      closed_at: 1_790_000_400,
      shares: [{ handle: 'writer', amount: '15000000' }],
      evidence: { writer: HASH },
      outcome: { kind: 'Approved' },
      owed: {},
      funded_tx: HASH,
      last_ledger: 7,
      last_event_id: '7-1',
    } as never);
    expect((await h.call('GET /escrows/v2-archived')).data).toMatchObject({ read_from: 'events', escrow: { status: 'Released', amount_usdc: '1.5', shares: [{ evidence_hash: HASH }] } });
    expect((await h.call('GET /escrows/nothing')).code).toBe('escrow_not_found');
    expect((await h.call(`GET /escrows?client=${client}&status=Released`)).data).toMatchObject({ total: 1, items: [{ task_id: 'v2-archived', funded_tx: HASH }] });
    expect((await h.call(`GET /escrows?client=${newWallet()}`)).data.total).toBe(0);
  });

  it('says so when Stellar cannot be read', async () => {
    vi.mocked(h.app.get(ContractsV2).read).mockRestore();
    h.chain.rpcStub.simulateTransaction.mockRejectedValue(new Error('the node is down'));
    expect(await h.call(`GET /escrows/${TASK}`)).toMatchObject({ status: 502, code: 'network_unavailable' });
  });

  it('prepares each step for who the contract asks', async () => {
    fund();
    const step = (action: string, source: string, extra: object = {}) => h.call(`POST /escrows/${TASK}/transactions`, { body: { action, source, ...extra } });
    expect((await step('approve', client)).data).toMatchObject({ function: 'approve', source: client });
    expect(await step('approve', arbiter)).toMatchObject({ status: 403, code: 'escrow_wrong_signer', data: { signer: 'client' } });
    expect(await step('arbitrate', client, { client_amount_usdc: '1' })).toMatchObject({ code: 'escrow_wrong_signer', data: { signer: 'arbiter' } });
    expect((await step('refund_expired', newWallet())).status).toBe(200);
    await step('settle_mutual', client, { client_amount_usdc: '0.5' });
    expect(vi.mocked(h.app.get(ContractsV2).build).mock.lastCall![2]).toEqual({ task_id: TASK, client_amount: 5_000_000n });
    await step('reject', client, { reason_hash: HASH });
    expect(vi.mocked(h.app.get(ContractsV2).build).mock.lastCall![2]).toEqual({ task_id: TASK, reason: Buffer.from(HASH, 'hex') });
    for (const [action, field] of [['arbitrate', 'client_amount_usdc'], ['reject', 'reason_hash'], ['claim', 'recipient']]) {
      expect((await step(action!, client)).data.errors).toMatchObject([{ field }]);
    }
  });

  describe('the work', () => {
    const run = (wallet = client) => h.call(`POST /escrows/${TASK}/execute`, { wallet });
    const events = () => h.events(`POST /escrows/${TASK}/execute`, { wallet: client });

    it('is done once the money is there, and its evidence goes to Stellar', async () => {
      await funded();
      h.chain.http.on('POST', A2A, (_, init) => {
        expect(messageOf(init)).toEqual({ text: 'Compare three wallets', contextId: `${TASK}:writer`, skillId: 'writer' });
        return agentAnswer({ texts: [OUTPUT] });
      });
      const told = await events();
      expect(told.map(({ type }) => type)).toEqual(['log', 'log', 'delivered', 'complete']);
      expect(told[2]?.data).toMatchObject({ agent: 'writer', verdict: 'passed', submit_tx: HASH });

      const { data } = await h.call(`GET /escrows/${TASK}`);
      expect(data).toMatchObject({ job: { status: 'delivered' }, deliveries: [{ agent: 'writer', submit_tx: HASH }] });
      const evidence = (await h.call(`GET /escrows/${TASK}/evidence/writer`)).data;
      expect(evidence).toMatchObject({ valid: true, on_chain_hash: data.deliveries[0].evidence_hash });

      const verify = (document: object) => h.call(`POST /escrows/${TASK}/evidence/writer/verifications`, { body: { document } });
      expect((await verify(evidence.document)).data.valid).toBe(true);
      expect((await verify({ ...evidence.document, task_id: 'another' })).data.valid).toBe(false);

      const file = await h.send(`GET /escrows/${TASK}/evidence/writer/package`, { wallet: client });
      expect(Buffer.from(await file.arrayBuffer()).subarray(0, 2).toString()).toBe('PK');
      expect((await h.call(`GET /escrows/${TASK}/evidence/writer/package`, { wallet: newWallet() })).code).toBe('escrow_not_found');
      expect((await h.call(`GET /escrows/${TASK}/evidence/nobody`)).code).toBe('delivery_not_found');
      expect((await run()).code).toBe('already_started');
    });

    it('goes on with who did not deliver', async () => {
      await funded(['writer', 'editor']);
      h.chain.http.on('POST', A2A, (_, init) => (messageOf(init).skillId === 'writer' ? agentAnswer({ texts: [OUTPUT] }) : agentAnswer({ texts: [] })));
      expect((await events()).at(-1)).toMatchObject({ type: 'error', code: 'agent_failed', data: { delivered: 1, expected: 2 } });
      const asked: (string | undefined)[] = [];
      h.chain.http.on('POST', A2A, (_, init) => {
        asked.push(messageOf(init).skillId);
        return agentAnswer({ texts: [OUTPUT] });
      });
      expect((await events()).at(-1)).toMatchObject({ type: 'complete', data: { delivered: 1, expected: 1 } });
      expect(asked).toEqual(['editor']);
    });

    it('does not start without the money, out of time, or for somebody else', async () => {
      expect((await run()).code).toBe('escrow_not_found');
      await h.app.get(EscrowV2Store).saveJob({ task_id: TASK, client, task_text: 'x', handles: ['writer'] });
      expect((await run()).code).toBe('escrow_not_on_chain');
      fund();
      expect((await run(newWallet())).code).toBe('escrow_not_yours');
      fund(TASK, ['writer'], { status: { tag: 'Released', values: undefined } });
      expect(await run()).toMatchObject({ code: 'escrow_closed', data: { escrow_status: 'Released' } });
      fund(TASK, ['writer'], { deadline: 1n });
      expect((await run()).code).toBe('deadline_passed');
      expect(h.chain.http.calls).toHaveLength(0);
    });
  });
});
