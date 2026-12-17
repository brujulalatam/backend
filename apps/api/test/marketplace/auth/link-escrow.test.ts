import { randomUUID } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { TaskRecords } from '@/marketplace/store/task-records';
import { createMarketplaceApp, type Harness, postJson } from '@test/marketplace/support/app';
import { openEscrow, signedDeposit } from '@test/marketplace/support/deposit';

/**
 * Port of agent/tests/test_link_escrow.py: submit-payment with
 * `link_task_id` updates the existing (team) task instead of creating one.
 *
 * Two inputs of the original no longer worked against the Python server
 * either, so they are adapted:
 * - it authenticated with an unsigned `alg=none` JWT, which
 *   `session_tokens.verify` rejects (401; see test_jwt_auth.py); a real
 *   session token is used here;
 * - its team task had `wallet_address=""`, but `link_task_id` only links a
 *   task bound to the caller (server.py:1355, `_load_task(..., wallet_address=wallet)`),
 *   so it answered 404; the task here is bound to the caller.
 *
 * `patch("server.SorobanServer")` becomes the RPC stub. The original sent a
 * placeholder `FAKE_XDR`; submit-payment now checks that the signed
 * transaction is the caller's own escrow deposit before sending it, so the
 * body carries a real signed `create_escrow` from the caller.
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('link_task_id', () => {
  it('updates the existing task', async () => {
    h = await createMarketplaceApp({ env: { X402_ENABLED: 'false', ORCHESTRATOR_SECRET_KEY: undefined } });
    h.mockRegistry([{ handle: 'test-agent', agent: 'GTEST', capabilities: ['research'], rate_stroops: 1_000_000 }]);
    const walletKp = Keypair.random();
    const wallet = walletKp.publicKey();

    // Pre-create a team task (as the hire-team flow does).
    const records = h.app.get(TaskRecords);
    const teamTaskId = randomUUID().replace(/-/g, '');
    await records.save(teamTaskId, {
      task_id: teamTaskId,
      wallet_address: wallet,
      agent_handle: 'test-agent',
      task: 'team test',
      escrow_tx: null,
      deadline_unix: 9999999999,
      status: 'pending',
      is_team: true,
    });
    const task = await records.load(teamTaskId);
    expect(task).not.toBeNull();
    expect(task?.escrow_tx === null || task?.escrow_tx === undefined || task?.escrow_tx === '').toBe(true);

    h.chain.rpcStub.sendTransaction.mockResolvedValue({ hash: 'fake_tx_hash', status: 'PENDING' });
    h.chain.rpcStub.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
    const depositTaskId = `x402-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    vi.spyOn(h.app.get(EscrowClient), 'getEscrowStatus').mockResolvedValue(openEscrow(depositTaskId, wallet, 'GTEST'));
    const signedXdr = signedDeposit({
      signer: walletKp,
      passphrase: h.settings.stellar.passphrase,
      contract: String(h.settings.x402.escrowContract),
      taskId: depositTaskId,
      agent: Keypair.random().publicKey(),
    });

    const resp = await h.request(
      '/api/submit-payment',
      postJson(
        {
          signed_xdr: signedXdr,
          agent_handle: 'test-agent',
          task: 'team test',
          budget_xlm: 10.0,
          task_id: 'payment-task-id',
          link_task_id: teamTaskId,
        },
        { authorization: `Bearer ${h.bearer(wallet)}` },
      ),
    );

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as Record<string, unknown>;
    // The TEAM task id, not the payment's task_id.
    expect(data.task_id).toBe(teamTaskId);
    expect(data.escrow_tx).toBe('fake_tx_hash');

    const updated = await records.load(teamTaskId);
    expect(updated?.escrow_tx).toBe('fake_tx_hash');
    expect(updated?.escrow_task_id).toBe(depositTaskId);
    expect(updated?.escrow_verified).toBe(true);
  });
});
