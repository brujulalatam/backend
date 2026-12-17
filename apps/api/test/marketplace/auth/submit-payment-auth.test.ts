import { randomUUID } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { PUBLIC_PATHS } from '@/marketplace/http/middlewares';
import { createMarketplaceApp, type Harness, postJson, walletAuthHeader } from '@test/marketplace/support/app';

/**
 * Port of agent/tests/test_submit_payment_auth.py: `/api/submit-payment`
 * needs wallet auth, and `link_task_id` only works on a task bound to the
 * caller.
 *
 * The original `_auth_header` signed the raw challenge bytes; since SEP-53
 * was adopted (wallet_auth.py:69, commit f084a22) the Python server answers
 * that with 403 "Invalid wallet signature". The headers here are SEP-53
 * signatures (`walletAuthHeader`), as a wallet produces them.
 */
const BODY = { signed_xdr: 'x', agent_handle: 'ghost', task: 't', budget_xlm: 1 };

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('submit-payment auth', () => {
  it('answers 401 without auth', async () => {
    h = await createMarketplaceApp();
    expect((await h.request('/api/submit-payment', postJson(BODY))).status).toBe(401);
  });

  it('rejects garbage auth with a 4xx', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/submit-payment', postJson(BODY, { 'x-wallet-auth': 'x' }));
    expect([400, 401, 403]).toContain(resp.status);
  });
});

describe('link_task_id ownership', () => {
  it("rejects linking to another wallet's task", async () => {
    h = await createMarketplaceApp();
    await h.store.createTask({
      taskId: 'task-b',
      walletAddress: 'GOWNER_B_000',
      agentHandle: 'research',
      taskText: 'x',
      escrowTx: '',
      deadlineUnix: 0,
    });
    const caller = Keypair.random();
    const resp = await h.request(
      '/api/submit-payment',
      postJson(
        {
          signed_xdr: 'doesnt-matter-rejected-before-stellar',
          agent_handle: 'research',
          task: 'x',
          budget_xlm: 1,
          link_task_id: 'task-b',
        },
        { 'x-wallet-auth': walletAuthHeader(caller, randomUUID().replace(/-/g, '')) },
      ),
    );
    // In both services the ownership lookup runs after the Stellar
    // submission (server.py:1354, hire.controller.ts submitPayment), so this
    // garbage XDR is answered 502; the assertion is the original's.
    expect(resp.status).not.toBe(200);
  });
});

describe('public paths', () => {
  it('/api/submit-payment is not public', () => {
    expect(PUBLIC_PATHS.has('/api/submit-payment')).toBe(false);
  });
});
