import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { createApi, type Harness, newWallet } from '@test/support/app';

describe('messages', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createApi({ env: { X402_ENABLED: 'false' } });
  });
  afterEach(() => void vi.restoreAllMocks());
  afterAll(() => h.close());

  const say = (wallet: string | undefined, context_id?: string) => h.call('POST /messages', { wallet, body: { task: 'continue', context_id } });
  const agents = () =>
    vi
      .spyOn(h.app.get(McpClient), 'sendA2aMessage')
      .mockImplementation(async (_, options) => ({ task_id: 't', context_id: options?.contextId ?? 'generated', status: 'completed', output: 'ok', raw: {} }));

  it('keeps the conversation of each wallet apart', async () => {
    const sent = agents();
    const contexts = () => sent.mock.calls.map(([, options]) => options?.contextId);
    const [alice, bob] = [newWallet(), newWallet()];
    expect(await say(alice, 'conv-1')).toMatchObject({ status: 201, data: { output: expect.stringContaining('ok'), context_id: 'conv-1', settlement_status: 'pending' } });
    const [hers] = contexts() as [string];
    expect(hers).toMatch(/^[0-9a-f]{24}:conv-1$/);

    await say(bob, 'conv-1');
    // Not even the whole id of her conversation takes him there.
    await say(bob, hers);
    expect(contexts().slice(1)).not.toContain(hers);

    const fresh = (await say(alice)).data.context_id;
    expect(contexts().at(-1)).toBe(`${hers.split(':')[0]}:${fresh}`);
  });

  it('is only for who signed in', async () => {
    const sent = agents();
    expect((await say(undefined, 'conv-1')).code).toBe('wallet_session_required');
    expect(sent).not.toHaveBeenCalled();
  });

  it('says that the agent failed, without the details', async () => {
    vi.spyOn(h.app.get(McpClient), 'sendA2aMessage').mockRejectedValue(new Error('http://mcp.test is down'));
    const failed = await say(newWallet());
    expect(failed).toMatchObject({ status: 502, code: 'agent_failed', data: { refund: null, escrow_task_id: null } });
    expect(JSON.stringify(failed)).not.toContain('mcp.test');
  });
});
