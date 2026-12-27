import { Account, Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { StellarAccounts } from '@/marketplace/stellar/identity';
import { createApi, type Harness, newWallet } from '@test/support/app';
import { i128, refused, simulated } from '@test/support/soroban';

const ISSUER = Keypair.random();

describe('wallets', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createApi({ env: { ORCHESTRATOR_SECRET_KEY: ISSUER.secret() } });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    h.settings.stellar.network = 'testnet';
  });
  afterAll(() => h.close());

  const holds = (usdc: bigint) => h.chain.rpcStub.simulateTransaction.mockResolvedValue(simulated(i128(usdc * 10_000_000n)));
  const hasNoTrustline = () => h.chain.rpcStub.simulateTransaction.mockResolvedValue(refused('HostError: Error(Contract, #13)'));

  it('links the wallets of an approved person, proven by both sessions', async () => {
    const wallet = newWallet();
    const link = (token: string, wallet_token: string) => h.call(`PUT /wallets/${wallet}`, { token, body: { wallet_token } });
    expect(await link('unknown', h.tokenOf(wallet))).toMatchObject({ status: 401, code: 'github_session_required' });
    expect(await link(h.access.signIn(7, 'pending'), h.tokenOf(wallet))).toMatchObject({ status: 403, code: 'person_not_approved' });
    expect(await link(h.access.signIn(7), 'forged')).toMatchObject({ status: 401, code: 'wallet_session_invalid' });
    expect(await link(h.access.signIn(7), h.tokenOf(newWallet()))).toMatchObject({ status: 403, code: 'wallet_mismatch' });
    expect(h.access.linked.size).toBe(0);

    expect(await link(h.access.signIn(7), h.tokenOf(wallet))).toMatchObject({ status: 200, data: { wallet } });
    const mine = await h.call('GET /wallets', { token: h.access.signIn(7) });
    expect(mine.data).toMatchObject({ total: 1, items: [{ wallet }] });
    expect((await h.call('GET /wallets', { token: h.access.signIn(8) })).data.total).toBe(0);

    expect(await h.call(`DELETE /wallets/${wallet}`, { token: h.access.signIn(8) })).toMatchObject({ status: 404 });
    expect((await h.call(`DELETE /wallets/${wallet}`, { token: h.access.signIn(7) })).status).toBe(200);
    expect(h.access.linked.size).toBe(0);
  });

  it('tells a wallet what it has, and nobody else', async () => {
    const wallet = newWallet();
    holds(12n);
    expect((await h.call(`GET /wallets/${wallet}`, { wallet })).data).toMatchObject({ wallet, approved: true, has_trustline: true, usdc_balance: '12' });
    hasNoTrustline();
    expect((await h.call(`GET /wallets/${wallet}`, { wallet })).data).toMatchObject({ has_trustline: false, usdc_balance: '0' });
    expect(await h.call(`GET /wallets/${wallet}`, { wallet: newWallet() })).toMatchObject({ status: 403, code: 'wallet_mismatch' });
    expect((await h.call(`GET /wallets/${wallet}`)).status).toBe(401);
    expect(await h.call('GET /wallets/GNOPE', { wallet })).toMatchObject({ status: 400, code: 'invalid_input' });
  });

  it('asks for the trustline first, then gives test USDC once', async () => {
    const wallet = newWallet();
    const prepare = () => h.call(`POST /wallets/${wallet}/preparation`, { wallet });
    hasNoTrustline();
    h.chain.horizonStub.loadAccount.mockResolvedValue(new Account(wallet, '1'));
    const first = await prepare();
    expect(first.data).toMatchObject({ has_trustline: false, mint_tx: null });
    const { operations } = TransactionBuilder.fromXDR(first.data.trustline_xdr, h.settings.stellar.passphrase);
    expect(operations).toMatchObject([{ type: 'changeTrust', line: { code: 'USDC', issuer: ISSUER.publicKey() } }]);

    holds(0n);
    h.chain.rpcStub.getAccount.mockResolvedValue(new Account(ISSUER.publicKey(), '1'));
    h.chain.rpcStub.sendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'a'.repeat(64) });
    h.chain.rpcStub.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
    expect((await prepare()).data).toMatchObject({ usdc_balance: '1000', trustline_xdr: null, mint_tx: 'a'.repeat(64) });
    const again = await prepare();
    expect(again).toMatchObject({ status: 429, code: 'mint_cooldown' });
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);

    holds(5n);
    expect((await prepare()).data).toMatchObject({ usdc_balance: '5', mint_tx: null });
  });

  it('gives nothing on the public network, nor to another wallet', async () => {
    const wallet = newWallet();
    expect(await h.call(`POST /wallets/${wallet}/preparation`, { wallet: newWallet() })).toMatchObject({ status: 403, code: 'wallet_mismatch' });
    h.settings.stellar.network = 'public';
    expect(await h.call(`POST /wallets/${wallet}/preparation`, { wallet })).toMatchObject({ status: 409, code: 'test_usdc_unavailable' });
  });

  it('funds a new account with test XLM', async () => {
    const wallet = newWallet();
    const fund = vi.spyOn(h.app.get(StellarAccounts), 'fundTestnet').mockResolvedValue(true);
    expect((await h.call(`POST /wallets/${wallet}/funding`)).data).toEqual({ wallet, funded: true });
    fund.mockResolvedValue(false);
    expect(await h.call(`POST /wallets/${wallet}/funding`)).toMatchObject({ status: 502, code: 'funding_failed' });
  });
});
