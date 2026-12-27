import { Account, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StellarAccounts } from '@/marketplace/stellar/identity';
import { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { createApi, type Harness, json, newWallet } from '@test/support/app';
import { skipWaits } from '@test/support/time';

const HORIZON = 'https://horizon-testnet.stellar.org';

describe('listings', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createApi();
  });
  afterEach(() => h.close());

  it('hides what tests and demos left behind, unless asked', async () => {
    h.mockRegistry([{ handle: 'research-agent', capabilities: ['research'], rate_stroops: 2_000_000, model_tier: 'pro' }, { handle: 'test-tool-1' }, { handle: 'demo-thing' }]);
    vi.spyOn(h.app.get(ToolRegistry), 'getRep').mockResolvedValue(42);
    expect((await h.call('GET /listings')).data).toMatchObject({
      total: 1,
      items: [{ handle: 'research-agent', tier: 'pro', capabilities: ['research'], rate_xlm: 0.2, reputation: 42 }],
    });
    expect((await h.call('GET /listings?include_test=true&limit=2')).data).toMatchObject({ total: 3, items: [{}, {}] });
    expect((await h.call('GET /listings?include_test=maybe')).code).toBe('invalid_input');
  });

  it('reads one with what its account holds and says', async () => {
    const { agent } = h.mockRegistry([{ handle: 'writer' }])[0]!;
    const base64 = (text: string) => Buffer.from(text).toString('base64');
    h.chain.http.on('GET', `${HORIZON}/accounts/${agent}`, () =>
      json({ balances: [{ asset_type: 'native', balance: '1.0' }, { asset_type: 'credit_alphanum4', asset_code: 'USDC', balance: '5' }], data: { 'cap:research': base64('1'), model_tier: base64('pro') } }),
    );
    expect((await h.call('GET /listings/writer')).data).toMatchObject({
      balances: [{ asset: 'XLM', balance: '1.0' }, { asset: 'USDC', balance: '5' }],
      manifest: { capabilities: ['research'], model_tier: 'pro', rate_stroops: null },
    });
    h.chain.http.on('GET', `${HORIZON}/accounts/`, () => json({ status: 404 }, 404));
    expect((await h.call('GET /listings/writer')).code).toBe('account_not_found');
    expect((await h.call('GET /listings/nobody')).code).toBe('agent_not_found');
  });

  it('finds who can do a job for the money there is', async () => {
    h.mockRegistry([
      { handle: 'cheap', capabilities: ['Research'], rate_stroops: 1_000_000 },
      { handle: 'pricey', capabilities: ['research'], rate_stroops: 900_000_000 },
      { handle: 'other', capabilities: ['design'] },
    ]);
    const search = (body: object) => h.call('POST /listings/search', { body });
    expect((await search({ capabilities: ['research'], budget_xlm: 1 })).data).toEqual({
      matches: [expect.objectContaining({ handle: 'cheap', rate_xlm: 0.1, reputation: 0, confidence: null })],
      knowledge_nodes: 0,
    });
    const wrong = await search({ capabilities: 'research', budget_xlm: 'a lot' });
    expect(wrong.data.errors.map(({ field }: { field: string }) => field).sort()).toEqual(['budget_xlm', 'capabilities']);
  });

  describe('listing a demo agent', () => {
    const body = { handle: 'new-agent', capabilities: ['research'], tier: 'budget', rate_stroops: 1000 };
    const run = () => h.events('POST /listings', { body });

    it('tells each step', async () => {
      skipWaits();
      const accounts = h.app.get(StellarAccounts);
      vi.spyOn(accounts, 'fundTestnet').mockResolvedValue(true);
      vi.spyOn(accounts, 'setCapabilityManifest').mockResolvedValue('manifest-tx');
      vi.spyOn(accounts, 'establishRepTrustline').mockResolvedValue('trust-tx');
      const register = vi.spyOn(h.app.get(ToolRegistry), 'submitRegisterTool').mockResolvedValue('register-tx');
      const events = await run();
      expect(events.map(({ data }) => (data as { step?: string }).step)).toEqual(['keypair', 'fund', 'manifest', 'trustline', 'register', undefined]);
      expect(events[2]?.data).toMatchObject({ tx_hash: 'manifest-tx' });
      expect(events.at(-1)).toMatchObject({ type: 'complete', data: { handle: 'new-agent', agent: (events[0]!.data as { agent: string }).agent } });
      expect(register.mock.calls[0]?.[1]).toMatchObject({ url: 'http://localhost:3001/invoke/new-agent', maxTokens: 4096 });
    });

    it('stops at the first one that fails', async () => {
      vi.spyOn(h.app.get(StellarAccounts), 'fundTestnet').mockResolvedValue(false);
      expect((await run()).at(-1)).toMatchObject({ type: 'error', code: 'funding_failed', data: { step: 'fund' } });
      h.settings.stellar.friendbotUrl = null;
      expect(await h.call('POST /listings', { body })).toMatchObject({ status: 409, code: 'funding_unavailable' });
    });
  });

  describe('taking an agent out', () => {
    const owner = Keypair.random();
    const wallet = owner.publicKey();
    const signedBy = (signer: Keypair) => {
      const tx = new TransactionBuilder(new Account(signer.publicKey(), '0'), { fee: '100', networkPassphrase: h.settings.stellar.passphrase })
        .addOperation(Operation.manageData({ name: 'anything', value: 'x' }))
        .setTimeout(300)
        .build();
      tx.sign(signer);
      return tx.toXDR();
    };
    const submit = (by: string | undefined, signed_xdr: string, handle = 'writer') => h.call(`POST /listings/${handle}/submissions`, { wallet: by, body: { signed_xdr } });
    beforeEach(() => void h.mockRegistry([{ handle: 'writer', agent: wallet }]));

    it('is signed by its owner, whose key is never asked for', async () => {
      vi.spyOn(h.app.get(ToolRegistry), 'buildDeactivateTx').mockResolvedValue({ unsigned_xdr: 'AAAA', handle: 'writer' });
      expect((await h.call('POST /listings/writer/deactivations', { wallet })).data).toMatchObject({ unsigned_xdr: 'AAAA', function: 'deactivate_tool', source: wallet });
      expect((await h.call('POST /listings/writer/deactivations')).status).toBe(401);
      expect((await h.call('POST /listings/writer/deactivations', { wallet: newWallet() })).code).toBe('agent_not_yours');

      h.chain.rpcStub.sendTransaction.mockResolvedValue({ hash: 'a'.repeat(64), status: 'PENDING' });
      h.chain.rpcStub.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
      expect((await submit(wallet, signedBy(owner))).data).toEqual({ handle: 'writer', tx_hash: 'a'.repeat(64), confirmed: true });
    });

    it('refuses everyone else, and what somebody else signed', async () => {
      expect((await submit(undefined, 'x')).status).toBe(401);
      expect((await submit(wallet, 'x', 'ghost')).code).toBe('agent_not_found');
      expect((await submit(newWallet(), 'x')).code).toBe('agent_not_yours');
      expect((await submit(wallet, 'x')).code).toBe('unknown_transaction');
      expect((await submit(wallet, signedBy(Keypair.random()))).code).toBe('wallet_mismatch');
      expect(h.chain.rpcStub.sendTransaction).not.toHaveBeenCalled();
    });
  });
});
