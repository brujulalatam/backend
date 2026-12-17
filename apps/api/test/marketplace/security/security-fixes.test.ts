import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthChallenges } from '@/marketplace/auth/challenges';
import { WalletAuthService } from '@/marketplace/auth/wallet-auth.service';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { HireController } from '@/marketplace/routes/hire.controller';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { TaskConflictError, TaskRecords } from '@/marketplace/store/task-records';
import { X402Service } from '@/marketplace/x402/x402.service';
import { createMarketplaceApp, type Harness, postJson, walletAuthHeader } from '@test/marketplace/support/app';
import { openEscrow, signedDeposit } from '@test/marketplace/support/deposit';

/**
 * Attack cases for the security fixes on top of the port (no Python
 * originals: every one of these attacks worked against the Python service).
 *
 * 1. A paid call settled or refunded whatever escrow its PAYMENT-SIGNATURE
 *    `task_id` named.
 * 2. submit-payment bound a task to any client `task_id` and rewrote an
 *    existing task's extras.
 * 3. execute-a2a passed the client's `context_id` straight to mcp-meta.
 * 4. Wallet auth accepted any challenge string.
 * 5. submit-payment submitted any signed transaction as the "payment".
 */
let h: Harness | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await h?.close();
  h = undefined;
});

const orchestrator = Keypair.random();
const ORCH_ENV = { ORCHESTRATOR_SECRET_KEY: orchestrator.secret() };

/** The facilitator confirms a payment made by `payer`. */
function payments(harness: Harness, payer: string): void {
  let n = 0;
  vi.spyOn(harness.app.get(X402Service), 'callFacilitatorVerify').mockImplementation(async () => {
    n += 1;
    return { success: true, txHash: `tx-${n}`, nonce: `tx-${n}`, wallet_address: payer };
  });
}

function paymentSignature(taskId: string): string {
  return Buffer.from(JSON.stringify({ txHash: 'ignored', task_id: taskId })).toString('base64');
}

describe('1. paid calls only spend the caller\'s own escrow', () => {
  async function setup(entry: Record<string, unknown>) {
    h = await createMarketplaceApp({ env: ORCH_ENV });
    const escrow = h.app.get(EscrowClient);
    vi.spyOn(escrow, 'getEscrowStatus').mockResolvedValue(entry as Awaited<ReturnType<EscrowClient['getEscrowStatus']>>);
    const settle = vi.spyOn(escrow, 'settleEscrow').mockResolvedValue({ hash: 'settle-tx', status: 'SUCCESS', error: null });
    const refund = vi.spyOn(escrow, 'refundEscrow').mockResolvedValue({ hash: 'refund-tx', status: 'SUCCESS', error: null });
    const work = vi.spyOn(h.app.get(McpClient), 'executeTool').mockResolvedValue({ adr: 'done' });
    return { settle, refund, work };
  }

  const attacker = Keypair.random().publicKey();
  const victim = Keypair.random().publicKey();

  async function debate(harness: Harness, wallet: string | null, taskId: string) {
    const headers: Record<string, string> = { 'payment-signature': paymentSignature(taskId) };
    if (wallet) headers.authorization = `Bearer ${harness.bearer(wallet)}`;
    return harness.request('/api/debate', postJson({ question: 'SQL or NoSQL?' }, headers));
  }

  it("refuses the victim's escrow: nothing runs, nothing is settled or refunded", async () => {
    const { settle, refund, work } = await setup(openEscrow('victim-task', victim, orchestrator.publicKey()));
    payments(h!, attacker);
    const resp = await debate(h!, attacker, 'victim-task');
    expect(resp.status).toBe(403);
    expect(await resp.json()).toEqual({ detail: 'The escrow for this task_id was funded by a different wallet' });
    expect(work).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(refund).not.toHaveBeenCalled();
  });

  it('needs wallet auth to use a payment at all', async () => {
    const { work } = await setup(openEscrow('t', victim, orchestrator.publicKey()));
    payments(h!, victim);
    expect((await debate(h!, null, 't')).status).toBe(401);
    expect(work).not.toHaveBeenCalled();
  });

  it("refuses the victim's copied PAYMENT-SIGNATURE (front-running)", async () => {
    const { work } = await setup(openEscrow('victim-task', victim, orchestrator.publicKey()));
    payments(h!, victim); // the copied header verifies as the victim's payment
    const resp = await debate(h!, attacker, 'victim-task');
    expect(resp.status).toBe(403);
    expect(work).not.toHaveBeenCalled();
    // The victim's own call still goes through: her nonce was not burnt.
    expect((await debate(h!, victim, 'victim-task')).status).toBe(200);
  });

  it('refuses an escrow that pays the caller instead of the orchestrator', async () => {
    const { work } = await setup(openEscrow('own', attacker, attacker));
    payments(h!, attacker);
    const resp = await debate(h!, attacker, 'own');
    expect(resp.status).toBe(403);
    expect(await resp.json()).toEqual({ detail: 'The escrow for this task_id does not pay the orchestrator' });
    expect(work).not.toHaveBeenCalled();
  });

  it('refuses a closed escrow, an escrow below the quote and one about to expire', async () => {
    const settled = { ...openEscrow('own', attacker, orchestrator.publicKey()), escrow_status: 'Settled' };
    await setup(settled);
    payments(h!, attacker);
    expect((await debate(h!, attacker, 'own')).status).toBe(409);
    await h!.close();

    // The debate quote is 0.25 × 1.5 = 0.375 USDC.
    await setup(openEscrow('own', attacker, orchestrator.publicKey(), 3_000_000));
    payments(h!, attacker);
    const small = await debate(h!, attacker, 'own');
    expect(small.status).toBe(402);
    expect(await small.json()).toEqual({ detail: 'The escrow for this task_id holds less than the quoted 0.375 USDC' });
    await h!.close();

    const soon = Math.trunc(Date.now() / 1000) + 30;
    await setup(openEscrow('own', attacker, orchestrator.publicKey(), 10_000_000, soon));
    payments(h!, attacker);
    expect((await debate(h!, attacker, 'own')).status).toBe(409);
  });

  it('spends one escrow once, even with two valid payments', async () => {
    const { settle, work } = await setup(openEscrow('own', attacker, orchestrator.publicKey()));
    payments(h!, attacker);
    const first = await debate(h!, attacker, 'own');
    expect(first.status).toBe(200);
    expect(((await first.json()) as Record<string, unknown>).settlement_status).toBe('settled');
    expect(settle).toHaveBeenCalledWith(expect.anything(), 'own', 2_500_000);
    const second = await debate(h!, attacker, 'own');
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ detail: 'The escrow for this task_id has already paid for another call' });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('the same checks guard /api/execute-a2a', async () => {
    h = await createMarketplaceApp({ env: ORCH_ENV });
    vi.spyOn(h.app.get(EscrowClient), 'getEscrowStatus').mockResolvedValue(
      openEscrow('victim-task', victim, orchestrator.publicKey()),
    );
    const work = vi.spyOn(h.app.get(McpClient), 'sendA2aMessage');
    payments(h, attacker);
    const resp = await h.request(
      '/api/execute-a2a',
      postJson(
        { task: 'x' },
        { 'payment-signature': paymentSignature('victim-task'), authorization: `Bearer ${h.bearer(attacker)}` },
      ),
    );
    expect(resp.status).toBe(403);
    expect(work).not.toHaveBeenCalled();
  });
});

describe('2 and 5. submit-payment only binds the caller\'s own, verified deposit', () => {
  const rate = 2_000_000;
  const owner = Keypair.random();
  const contract = 'CAMPNA3TNE23UYM5WSTXHQWA5HGU7HL6M2T64R5VNQT5PJS6UBIXOCCO';
  const taskId = 'a'.repeat(32);

  async function setup() {
    h = await createMarketplaceApp({ env: ORCH_ENV });
    h.app.get(HireController).pollIntervalMs = 0;
    h.mockRegistry([{ handle: 'writer', agent: Keypair.random().publicKey(), rate_stroops: rate }]);
    h.chain.rpcStub.sendTransaction.mockResolvedValue({ hash: 'deposit-tx', status: 'PENDING' });
    h.chain.rpcStub.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
    const status = vi
      .spyOn(h.app.get(EscrowClient), 'getEscrowStatus')
      .mockResolvedValue(openEscrow(taskId, owner.publicKey(), orchestrator.publicKey(), rate));
    return status;
  }

  function deposit(harness: Harness, overrides: Partial<Parameters<typeof signedDeposit>[0]> = {}): string {
    return signedDeposit({
      signer: owner,
      passphrase: harness.settings.stellar.passphrase,
      contract,
      taskId,
      agent: orchestrator.publicKey(),
      amountStroops: BigInt(rate),
      ...overrides,
    });
  }

  async function submit(harness: Harness, wallet: Keypair, signedXdr: string, extra: Record<string, unknown> = {}) {
    return harness.request(
      '/api/submit-payment',
      postJson(
        { signed_xdr: signedXdr, agent_handle: 'writer', task: 'Write it', budget_xlm: 1, task_id: taskId, ...extra },
        { authorization: `Bearer ${harness.bearer(wallet.publicKey())}` },
      ),
    );
  }

  it('binds a verified deposit to the caller', async () => {
    await setup();
    const resp = await submit(h!, owner, deposit(h!));
    expect(resp.status).toBe(200);
    expect(((await resp.json()) as Record<string, unknown>).task_id).toBe(taskId);
    expect(await h!.app.get(TaskRecords).load(taskId, owner.publicKey())).toMatchObject({
      escrow_tx: 'deposit-tx',
      escrow_task_id: taskId,
      escrow_verified: true,
    });
  });

  it("cannot take over or rewrite another wallet's task", async () => {
    await setup();
    const records = h!.app.get(TaskRecords);
    await records.save(taskId, {
      task_id: taskId,
      wallet_address: owner.publicKey(),
      agent_handle: 'writer',
      task: 'mine',
      status: 'complete',
      result: { final_response: 'the deliverable' },
    });
    const attacker = Keypair.random();
    const resp = await submit(h!, attacker, deposit(h!, { signer: attacker }));
    expect(resp.status).toBe(409);
    expect(h!.chain.rpcStub.sendTransaction).not.toHaveBeenCalled();
    expect(await records.load(taskId)).toMatchObject({
      wallet_address: owner.publicKey(),
      result: { final_response: 'the deliverable' },
    });
    // The store refuses a second save under the same id, extras included.
    await expect(records.save(taskId, { wallet_address: attacker.publicKey(), result: null })).rejects.toBeInstanceOf(
      TaskConflictError,
    );
    expect((await records.load(taskId))?.result).toEqual({ final_response: 'the deliverable' });
  });

  it('refuses transactions that are not the caller\'s own deposit for this task', async () => {
    await setup();
    const other = Keypair.random();
    const cases: [Partial<Parameters<typeof signedDeposit>[0]>, number, string][] = [
      [{ fn: 'settle' }, 400, 'signed_xdr does not call create_escrow'],
      [{ contract: 'CDUQPQI6SCMDBWK4ZKBMJGMGSJHHO5ARKDW45M7GJSEFNC44RUPD2WJQ' }, 400, 'signed_xdr does not call the escrow contract'],
      [{ client: other.publicKey() }, 403, 'The escrow deposit must be funded by the authenticated wallet'],
      [{ source: other.publicKey() }, 403, 'signed_xdr must be sent from the authenticated wallet'],
      [{ agent: other.publicKey() }, 400, 'The escrow deposit does not pay the expected agent'],
      [{ amountStroops: BigInt(rate - 1) }, 400, `The escrow deposit is below the agent's rate (${rate} stroops)`],
      [{ taskId: 'b'.repeat(32) }, 400, 'task_id does not match the task id of the escrow deposit'],
    ];
    for (const [overrides, status, detail] of cases) {
      const resp = await submit(h!, owner, deposit(h!, overrides));
      expect([resp.status, await resp.json()]).toEqual([status, { detail }]);
    }
    const custom = await submit(h!, owner, deposit(h!, { taskId: 'victim-context' }), { task_id: 'victim-context' });
    expect(custom.status).toBe(400);
    expect((await submit(h!, owner, 'not-xdr')).status).toBe(400);
    expect(h!.chain.rpcStub.sendTransaction).not.toHaveBeenCalled();
  });

  it('keeps an unconfirmed escrow, refuses to execute it, and runs it once the chain confirms', async () => {
    const status = await setup();
    status.mockResolvedValue({ task_id: taskId, status: 'not_found' });
    expect((await submit(h!, owner, deposit(h!))).status).toBe(200);
    expect(await h!.app.get(TaskRecords).load(taskId)).toMatchObject({ escrow_verified: false });

    const auth = { authorization: `Bearer ${h!.bearer(owner.publicKey())}` };
    const refused = await h!.request(`/api/execute/${taskId}`, { headers: auth });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ detail: 'The escrow for this task is not confirmed on chain yet' });

    status.mockResolvedValue(openEscrow(taskId, owner.publicKey(), orchestrator.publicKey(), rate));
    vi.spyOn(h!.app.get(McpClient), 'sendA2aMessage').mockResolvedValue({
      task_id: 'a2a',
      context_id: taskId,
      status: 'completed',
      output: 'done',
      raw: {},
    });
    const ran = await h!.request(`/api/execute/${taskId}`, { headers: auth });
    expect(ran.status).toBe(200);
    await ran.text();
    expect(await h!.app.get(TaskRecords).load(taskId)).toMatchObject({ escrow_verified: true });
  });
});

describe('3. A2A conversations are kept per wallet', () => {
  async function call(harness: Harness, wallet: string | null, contextId?: string) {
    const headers: Record<string, string> = wallet ? { authorization: `Bearer ${harness.bearer(wallet)}` } : {};
    return harness.request('/api/execute-a2a', postJson({ task: 'continue', context_id: contextId }, headers));
  }

  it('namespaces ids upstream and hands the client its own id back', async () => {
    h = await createMarketplaceApp({ env: { X402_ENABLED: 'false' } });
    const send = vi.spyOn(h.app.get(McpClient), 'sendA2aMessage').mockImplementation(async (_text, options) => ({
      task_id: 't',
      context_id: options?.contextId ?? 'generated',
      status: 'completed',
      output: 'ok',
      raw: {},
    }));
    const alice = Keypair.random().publicKey();
    const bob = Keypair.random().publicKey();

    const mine = await call(h, alice, 'conv-1');
    expect(((await mine.json()) as Record<string, unknown>).context_id).toBe('conv-1');
    const aliceUpstream = send.mock.calls[0]?.[1]?.contextId as string;
    expect(aliceUpstream).toMatch(/^[0-9a-f]{24}:conv-1$/);

    await call(h, bob, 'conv-1');
    expect(send.mock.calls[1]?.[1]?.contextId).not.toBe(aliceUpstream);
    // Even Alice's full upstream id does not reach her conversation.
    await call(h, bob, aliceUpstream);
    expect(send.mock.calls[2]?.[1]?.contextId).not.toBe(aliceUpstream);

    // No context id: a fresh one in the caller's namespace.
    const fresh = (await (await call(h, alice)).json()) as Record<string, unknown>;
    expect(String(send.mock.calls[3]?.[1]?.contextId)).toBe(`${aliceUpstream.split(':')[0]}:${String(fresh.context_id)}`);
  });

  it('refuses a context_id from a caller without a wallet', async () => {
    h = await createMarketplaceApp({ env: { X402_ENABLED: 'false' } });
    const send = vi.spyOn(h.app.get(McpClient), 'sendA2aMessage');
    const resp = await call(h, null, 'conv-1');
    expect(resp.status).toBe(401);
    expect(await resp.json()).toEqual({ detail: 'context_id requires wallet authentication' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('4. only challenges issued by this server sign anyone in', () => {
  const kp = Keypair.random();
  const PATH = '/api/execute/nonexistent-task'; // 404 means auth passed

  it('refuses a made-up challenge, on the header and on /api/auth/session', async () => {
    h = await createMarketplaceApp();
    const made = randomBytes(16).toString('hex');
    const header = await h.request(PATH, { headers: { 'x-wallet-auth': walletAuthHeader(kp, made) } });
    expect(header.status).toBe(401);
    expect(await header.json()).toEqual({ detail: 'Challenge was not issued by this server or has expired' });

    const sig = JSON.parse(Buffer.from(walletAuthHeader(kp, made), 'base64').toString('utf8')) as Record<string, string>;
    const session = await h.request('/api/auth/session', postJson(sig));
    expect(session.status).toBe(401);
  });

  it('accepts its own challenges, as the dashboard fetches them', async () => {
    h = await createMarketplaceApp();
    h.chain.rpcStub.getAccount.mockRejectedValue(new Error('Account not found'));
    const { challenge } = (await (await h.request(`/api/auth/challenge-tx?public_key=${kp.publicKey()}`)).json()) as {
      challenge: string;
    };
    expect(challenge).toHaveLength(28);
    const sig = JSON.parse(Buffer.from(walletAuthHeader(kp, challenge), 'base64').toString('utf8')) as Record<string, string>;
    const session = await h.request('/api/auth/session', postJson(sig));
    expect(session.status).toBe(200);

    const plain = (await (await h.request('/api/auth/challenge')).json()) as { challenge: string };
    expect(plain.challenge).toHaveLength(32);
    expect((await h.request(PATH, { headers: { 'x-wallet-auth': walletAuthHeader(kp, plain.challenge) } })).status).toBe(404);
  });

  it("refuses another key's challenge, a tampered one and another server's", async () => {
    h = await createMarketplaceApp();
    const other = Keypair.random();
    const challenges = h.app.get(WalletAuthService).challenges;
    const bound = challenges.issue(other.publicKey(), 'message');
    expect((await h.request(PATH, { headers: { 'x-wallet-auth': walletAuthHeader(kp, bound) } })).status).toBe(401);

    const good = challenges.issue('', 'message');
    const tampered = `${good.slice(0, -1)}${good.endsWith('A') ? 'B' : 'A'}`;
    expect((await h.request(PATH, { headers: { 'x-wallet-auth': walletAuthHeader(kp, tampered) } })).status).toBe(401);

    const foreign = new AuthChallenges(randomBytes(32)).issue('', 'message');
    expect((await h.request(PATH, { headers: { 'x-wallet-auth': walletAuthHeader(kp, foreign) } })).status).toBe(401);
  });

  it('a captured header stops working once the challenge expires, even after its nonces are pruned', async () => {
    h = await createMarketplaceApp();
    const header = walletAuthHeader(kp, h.challenge());
    expect((await h.request(PATH, { headers: { 'x-wallet-auth': header } })).status).toBe(404);
    expect((await h.request(PATH, { headers: { 'x-wallet-auth': header } })).status).toBe(404);
    expect((await h.request(PATH, { headers: { 'x-wallet-auth': header } })).status).toBe(401);

    // Five minutes later the sweeper prunes the used nonces; the original
    // then accepted the same header again.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 301_000 });
    await h.store.cleanupNonces(300);
    const replay = await h.request(PATH, { headers: { 'x-wallet-auth': header } });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ detail: 'Challenge was not issued by this server or has expired' });
  });
});
