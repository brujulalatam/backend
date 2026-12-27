import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { EvidenceClient } from '@/marketplace/stellar/evidence';
import { TaskConflictError, TaskRecords } from '@/marketplace/store/task-records';
import { A2A, A2A_STREAM, agentAnswer, fakeEscrow, messageOf, seedJob, words } from '@test/support/agents';
import { createApi, type Harness, json, newWallet } from '@test/support/app';
import { openEscrow, signedDeposit } from '@test/support/deposit';
import { skipWaits } from '@test/support/time';

const orchestrator = Keypair.random();
const WITH_ORCHESTRATOR = { ORCHESTRATOR_SECRET_KEY: orchestrator.secret() };
const HASH = 'a'.repeat(64);

describe('hires', () => {
  let h: Harness;
  afterEach(() => h.close());

  const stored = (taskId: string) => h.app.get(TaskRecords).load(taskId);

  describe('hiring and running', () => {
    it('hires, runs and reads: each wallet its own', async () => {
      h = await createApi({ env: { X402_ENABLED: 'false' } });
      h.mockRegistry([{ handle: 'writer', capabilities: ['writing'] }]);
      const wallet = newWallet();
      expect(await h.call('POST /hires', { wallet, body: { agent: 'nobody', task: 'x' } })).toMatchObject({ status: 404, code: 'agent_not_found' });
      const hire = await h.call('POST /hires', { wallet, body: { agent: 'writer', task: 'Write a note' } });
      expect(hire).toMatchObject({ status: 201, data: { agent: 'writer', status: 'pending', output: null, escrow_tx: null } });
      const { task_id } = hire.data;

      const sent = vi.fn<(init: RequestInit) => void>();
      h.chain.http.on('POST', A2A, (_, init) => {
        sent(init);
        return agentAnswer({ texts: ['Part one', 'Part two'], contextId: 'ctx-9' });
      });
      const run = await h.send(`POST /hires/${task_id}/execute`, { wallet });
      expect(run.headers.get('content-type')).toContain('text/event-stream');
      const events = (await run.text()).split('\n\n').filter(Boolean).map((block) => JSON.parse(block.slice(6)));
      expect(events.map(({ type }) => type)).toEqual(['log', 'tool_call', 'complete']);
      expect(events.at(-1).data).toEqual({ task_id });
      expect(messageOf(sent.mock.calls[0]![0])).toEqual({ text: 'Write a note', contextId: task_id, skillId: 'writer' });

      const read = await h.call(`GET /hires/${task_id}`, { wallet });
      expect(read.data).toMatchObject({ status: 'complete', settlement_status: 'pending' });
      expect(read.data.output).toContain('Part one');
      expect(await stored(task_id)).toMatchObject({ context_id: 'ctx-9', result: { final_response: 'Part one\n\nPart two' } });
      for (const route of [`GET /hires/${task_id}`, `POST /hires/${task_id}/execute`, `POST /hires/${task_id}/settlement`]) {
        expect([route, (await h.call(route, { wallet: newWallet() })).code]).toEqual([route, 'not_found']);
      }
    });

    it('runs a job once, and again only if it failed', async () => {
      h = await createApi();
      const wallet = await seedJob(h, 't1');
      const run = () => h.events('POST /hires/t1/execute', { wallet });
      h.chain.http.on('POST', A2A, () => agentAnswer({ texts: [], state: 'failed' }));
      expect((await run()).at(-1)).toMatchObject({ type: 'error', code: 'agent_failed' });
      expect(await stored('t1')).toMatchObject({ status: 'failed' });

      h.chain.http.on('POST', A2A, () => new Response('oops', { status: 500 }));
      const broken = await run();
      expect(broken.at(-1)).toMatchObject({ type: 'error', code: 'agent_failed' });
      expect(JSON.stringify(broken)).not.toContain('mcp.test');

      h.chain.http.on('POST', A2A, () => agentAnswer({ contextId: null }));
      expect((await run()).at(-1)?.type).toBe('complete');
      expect(await stored('t1')).toMatchObject({ status: 'complete', context_id: 't1' });
      expect(await h.call('POST /hires/t1/execute', { wallet })).toMatchObject({ status: 409, code: 'already_started' });
    });

    it('tells that a debate moves, not what it says: that is not paid yet', async () => {
      h = await createApi();
      const wallet = await seedJob(h, 't1', { agent_handle: 'adr-debate', task: 'Postgres or Mongo?' });
      h.chain.http.on('POST', A2A_STREAM, () =>
        new Response(
          [
            'event: progress\ndata: {"round": 1, "text": "the secret argument"}\n',
            'event: result\ndata: {"contextId": "ctx-d", "artifacts": [{"parts": [{"text": "ADR part 1"}, {"kind": "data"}]}, {"parts": [{"text": "ADR part 2"}]}]}\n\n',
          ].join('\n'),
        ),
      );
      const events = await h.events('POST /hires/t1/execute', { wallet });
      expect(events.map(({ type }) => type)).toEqual(['log', 'progress', 'complete']);
      expect(JSON.stringify(events)).not.toContain('secret argument');
      expect(await stored('t1')).toMatchObject({ context_id: 'ctx-d', result: { final_response: 'ADR part 1\n\nADR part 2' } });
    });

    it.each([
      ['an error', 'event: error\ndata: {"error": "moderator down"}\n\nevent: result\ndata: {"artifacts": [{"parts": [{"text": "late"}]}]}\n\n'],
      ['no result', 'event: progress\ndata: {"round": 1}\n\n'],
      ['an empty result', 'event: result\ndata: {"artifacts": [{"parts": [{"text": ""}]}]}\n\n'],
    ])('fails a debate that ends with %s', async (_, body) => {
      h = await createApi();
      const wallet = await seedJob(h, 't1', { agent_handle: 'adr-debate' });
      h.chain.http.on('POST', A2A_STREAM, () => new Response(body));
      expect((await h.events('POST /hires/t1/execute', { wallet })).at(-1)).toMatchObject({ type: 'error', code: 'agent_failed' });
      expect(await stored('t1')).toMatchObject({ status: 'failed' });
    });

    it('lists the paid ones for everybody, without saying what they are about', async () => {
      h = await createApi();
      await h.store.createTask({ taskId: 't-paid', agentHandle: 'writer', escrowTx: HASH, deadlineUnix: 123, taskText: 'something private' });
      await h.store.createTask({ taskId: 't-free', agentHandle: 'writer' });
      const { data } = await h.call('GET /hires?limit=10');
      expect(data).toMatchObject({
        total: 1,
        items: [{ task_id: 't-paid', escrow_tx: HASH, escrow_tx_url: `https://stellar.expert/explorer/testnet/tx/${HASH}`, settlement_status: 'expired' }],
      });
      expect(JSON.stringify(data)).not.toContain('private');
      expect((await h.call('GET /hires?limit=abc')).code).toBe('invalid_input');
    });
  });

  describe('deposits', () => {
    const PRICE = 2_000_000;
    const owner = Keypair.random();
    const wallet = owner.publicKey();
    const TASK = 'a'.repeat(32);
    type Bend = Partial<Parameters<typeof signedDeposit>[0]>;

    const deposit = (bend: Bend = {}) =>
      signedDeposit({
        signer: owner,
        passphrase: h.settings.stellar.passphrase,
        contract: h.settings.x402.escrowContract!,
        taskId: TASK,
        agent: orchestrator.publicKey(),
        amountStroops: BigInt(PRICE),
        ...bend,
      });
    const submit = (signed_xdr: string, body: object = { agent: 'writer', task: 'Write it' }, by = wallet) =>
      h.call('POST /hires/submissions', { wallet: by, body: { signed_xdr, ...body } });

    async function setUp(entry: Record<string, unknown> = openEscrow(TASK, wallet, orchestrator.publicKey(), PRICE)) {
      h = await createApi({ env: WITH_ORCHESTRATOR });
      skipWaits();
      h.mockRegistry([{ handle: 'writer', rate_stroops: PRICE }]);
      h.chain.rpcStub.sendTransaction.mockResolvedValue({ hash: HASH, status: 'PENDING' });
      h.chain.rpcStub.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
      return fakeEscrow(h, entry).status;
    }

    it('prepares one for the agent', async () => {
      await setUp();
      const build = vi.spyOn(h.app.get(EscrowClient), 'buildEscrowTx').mockResolvedValue({ unsigned_xdr: 'AAAA' } as Awaited<ReturnType<EscrowClient['buildEscrowTx']>>);
      const body = { wallet, amount_usdc: '0.25', agent: 'writer', deadline_seconds: 600 };
      expect(await h.call('POST /hires/transactions', { body })).toMatchObject({
        status: 200,
        data: { unsigned_xdr: 'AAAA', function: 'create_escrow', source: wallet, amount_usdc: '0.25', agent_identity: { agent: 'writer', payment_address: orchestrator.publicKey() } },
      });
      expect(build).toHaveBeenCalledWith(expect.objectContaining({ agentPublic: orchestrator.publicKey(), amountStroops: 2_500_000 }));
      expect((await h.call('POST /hires/transactions', { body: { ...body, agent: 'nobody' } })).code).toBe('agent_not_found');
      expect((await h.call('POST /hires/transactions', { body: { amount_usdc: '0.25' } })).data.errors).toContainEqual(expect.objectContaining({ field: 'wallet' }));
    });

    it('sends it and makes the job', async () => {
      await setUp();
      expect(await submit(deposit())).toMatchObject({ status: 201, data: { task_id: TASK, agent: 'writer', escrow_tx: HASH } });
      expect(await stored(TASK)).toMatchObject({ wallet_address: wallet, escrow_task_id: TASK, escrow_verified: true });
    });

    it('pays with it for a job that exists, at the price of its agent', async () => {
      await setUp();
      const records = h.app.get(TaskRecords);
      await records.save('t1', { task_id: 't1', wallet_address: wallet, agent_handle: 'writer', task: 'x', status: 'pending', result: null });
      expect((await submit(deposit({ amountStroops: 1n }), { link_to: 't1' })).code).toBe('deposit_invalid');
      expect((await submit(deposit(), { link_to: 't1' })).data).toMatchObject({ task_id: 't1', escrow_tx: HASH });
      expect(await stored('t1')).toMatchObject({ escrow_task_id: TASK, escrow_verified: true });

      const stranger = Keypair.random();
      expect((await submit(deposit({ signer: stranger }), { link_to: 't1' }, stranger.publicKey())).code).toBe('not_found');
    });

    it('sends nothing that is not the own deposit of the wallet, for this agent', async () => {
      await setUp();
      const other = Keypair.random().publicKey();
      const cases: [string, Bend][] = [
        ['deposit_invalid', { fn: 'settle' }],
        ['deposit_invalid', { contract: 'CDUQPQI6SCMDBWK4ZKBMJGMGSJHHO5ARKDW45M7GJSEFNC44RUPD2WJQ' }],
        ['deposit_invalid', { agent: other }],
        ['deposit_invalid', { amountStroops: BigInt(PRICE - 1) }],
        ['deposit_invalid', { taskId: 'made-up-id' }],
        ['wallet_mismatch', { client: other }],
        ['wallet_mismatch', { source: other }],
      ];
      for (const [code, bend] of cases) expect([bend, (await submit(deposit(bend))).code]).toEqual([bend, code]);
      expect((await submit('not-xdr')).code).toBe('deposit_invalid');
      expect((await submit(deposit(), {})).data.errors.map(({ field }: { field: string }) => field)).toEqual(['agent', 'task']);
      expect((await h.call('POST /hires/submissions', { body: {} })).status).toBe(401);
      expect(h.chain.rpcStub.sendTransaction).not.toHaveBeenCalled();
    });

    it('cannot take over the job of another wallet', async () => {
      await setUp();
      const records = h.app.get(TaskRecords);
      const job = { task_id: TASK, wallet_address: wallet, agent_handle: 'writer', task: 'mine', status: 'complete', result: { final_response: 'the deliverable' } };
      await records.save(TASK, job);
      const attacker = Keypair.random();
      expect((await submit(deposit({ signer: attacker }), undefined, attacker.publicKey())).code).toBe('task_id_in_use');
      expect(h.chain.rpcStub.sendTransaction).not.toHaveBeenCalled();
      await expect(records.save(TASK, { wallet_address: attacker.publicKey(), result: null })).rejects.toBeInstanceOf(TaskConflictError);
      expect(await stored(TASK)).toMatchObject({ wallet_address: wallet, result: { final_response: 'the deliverable' } });
    });

    it('keeps one the network has not confirmed, and runs the job once it does', async () => {
      const status = await setUp({ task_id: TASK, status: 'not_found' });
      expect((await submit(deposit())).status).toBe(201);
      expect(await stored(TASK)).toMatchObject({ escrow_verified: false });
      expect((await h.call(`POST /hires/${TASK}/execute`, { wallet })).code).toBe('escrow_not_on_chain');

      status.mockResolvedValue(openEscrow(TASK, wallet, orchestrator.publicKey(), PRICE) as never);
      h.chain.http.on('POST', A2A, () => agentAnswer());
      expect((await h.events(`POST /hires/${TASK}/execute`, { wallet })).at(-1)?.type).toBe('complete');
      expect(await stored(TASK)).toMatchObject({ escrow_verified: true });
    });

    it('believes a deposit the wallet says it sent when the network has it, and it is enough', async () => {
      const status = await setUp(openEscrow('t1', wallet, orchestrator.publicKey(), 1));
      await h.app.get(TaskRecords).save('t1', { task_id: 't1', wallet_address: wallet, agent_handle: 'writer', task: 'x', status: 'pending', result: null });
      const link = (by: string) => h.call('PUT /hires/t1/escrow', { wallet: by, body: { escrow_tx: HASH } });
      expect((await link(newWallet())).code).toBe('not_found');
      expect((await link(wallet)).data.escrow_tx).toBe(HASH);
      expect((await h.call('POST /hires/t1/execute', { wallet })).code).toBe('escrow_not_on_chain');
      status.mockResolvedValue(openEscrow('t1', wallet, orchestrator.publicKey(), PRICE) as never);
      h.chain.http.on('POST', A2A, () => agentAnswer());
      expect((await h.events('POST /hires/t1/execute', { wallet })).at(-1)?.type).toBe('complete');
    });

    it('shows what the network holds, next to what is known here', async () => {
      const status = await setUp({ ...openEscrow('t1', wallet, orchestrator.publicKey(), PRICE, 99) });
      await h.store.createTask({ taskId: 't1', escrowTx: HASH, deadlineUnix: 99 });
      expect((await h.call('GET /hires/t1/escrow')).data).toEqual({
        task_id: 't1',
        on_chain: true,
        escrow_status: 'Created',
        client: wallet,
        agent: orchestrator.publicKey(),
        amount_usdc: '0.2000000',
        deadline_unix: 99,
        settlement_status: 'expired',
        contract_id: h.settings.x402.escrowContract,
        contract_url: `https://stellar.expert/explorer/testnet/contract/${h.settings.x402.escrowContract}`,
      });
      status.mockResolvedValue({ task_id: 't2', status: 'not_found' } as never);
      expect((await h.call('GET /hires/t2/escrow')).data).toMatchObject({ on_chain: false, escrow_status: null, settlement_status: null });
    });
  });

  describe('settlement', () => {
    const ATTESTED = { hash: 'b'.repeat(64), status: 'SUCCESS', error: null };

    async function setUp(output: string, gate: [boolean, string]) {
      h = await createApi({ env: WITH_ORCHESTRATOR });
      const wallet = await seedJob(h, 't1', {
        escrow_tx: HASH,
        deadline_unix: Math.trunc(Date.now() / 1000) + 300,
        status: 'complete',
        result: { final_response: output, called_tools: ['a2a'] },
      });
      const escrow = fakeEscrow(h, openEscrow('t1', wallet, orchestrator.publicKey()));
      const attest = vi.spyOn(h.app.get(EvidenceClient), 'attest').mockResolvedValue(ATTESTED);
      vi.spyOn(h.app.get(EvidenceClient), 'settlementAllowed').mockResolvedValue(gate);
      h.chain.http.on('GET', 'http://mcp.test/v1/cost/', () => json({ total_stroops: 1500, entries: [], by_agent: { writer: 1500 } }));
      return { wallet, attest, ...escrow, settleNow: () => h.call('POST /hires/t1/settlement', { wallet }) };
    }

    it('pays what the work cost when Stellar allows it, once', async () => {
      const { settleNow, attest, settle, refund } = await setUp(words(40), [true, 'a passing attestation matches']);
      expect((await settleNow()).data).toMatchObject({
        settlement_status: 'settled',
        settlement: { tx: 'c'.repeat(64), cost_usdc: '0.0001500' },
        refund: null,
        evidence: { verdict: 'passed', attestation: { status: 'SUCCESS' }, gate: { allowed: true, reason: 'a passing attestation matches' } },
      });
      expect(attest.mock.calls[0]?.slice(1, 3)).toEqual(['t1', orchestrator.publicKey()]);
      expect(settle.mock.calls[0]?.slice(1)).toEqual(['t1', 1500]);
      expect((await settleNow()).data).toMatchObject({ settlement_status: 'settled', settlement: null });
      expect(settle).toHaveBeenCalledTimes(1);
      expect(refund).not.toHaveBeenCalled();
    });

    it('gives the money back when the delivery failed and Stellar says so', async () => {
      const { settleNow, settle } = await setUp('Error: the agent failed', [false, 'the attestation failed']);
      expect((await settleNow()).data).toMatchObject({ settlement_status: 'refunded', settlement: null, refund: { tx: 'e'.repeat(64), status: 'SUCCESS' }, evidence: { verdict: 'failed' } });
      expect(settle).not.toHaveBeenCalled();
      expect(await h.store.getTask('t1')).toMatchObject({ refunded: 1, status: 'refunded' });
    });

    it('moves nothing when the verdict could not be written', async () => {
      const { settleNow, attest, settle, refund } = await setUp('Error: the agent failed', [false, 'no attestation on chain for this task']);
      attest.mockRejectedValue(new Error('the network is down'));
      expect((await settleNow()).data).toMatchObject({ settlement_status: 'pending', settlement: null, refund: null, evidence: { attestation: { status: 'ERROR', tx: null } } });
      expect(settle).not.toHaveBeenCalled();
      expect(refund).not.toHaveBeenCalled();
    });

    it('needs something delivered', async () => {
      h = await createApi();
      const wallet = await seedJob(h, 't1');
      expect(await h.call('POST /hires/t1/settlement', { wallet })).toMatchObject({ status: 409, code: 'wrong_state', data: { hire_status: 'pending' } });
    });
  });
});
