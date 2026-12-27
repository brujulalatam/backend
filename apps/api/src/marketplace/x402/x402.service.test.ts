import { describe, expect, it, vi } from 'vitest';
import { quoteToUnits, transferToRecipient } from '@/marketplace/x402/x402.service';
import { type FakeChain, json, newWallet } from '@test/support/app';
import { skipWaits } from '@test/support/time';
import { header, x402Unit } from '@test/support/x402';

const HORIZON = 'https://horizon-testnet.stellar.org';
const PAY_TO = 'CAMPNA3TNE23UYM5WSTXHQWA5HGU7HL6M2T64R5VNQT5PJS6UBIXOCCO';
const PAYER = 'GCKRS77C3OEUFPE4UEDYPPVS2I7357QNCBUMYTJDLR5PNQNBU2S26RNL';
/** Who issues the USDC of `BASE_ENV`. */
const USDC_ISSUER = 'GAT6TN4C2ECKUMKZTTRQS65RATLH7W7FG3UYPBQEWTEWL5PET2WR3F6X';

const payment = (fields = {}) => ({ type: 'payment', from: PAYER, to: PAY_TO, amount: '0.6750000', asset_code: 'USDC', asset_issuer: USDC_ISSUER, ...fields });

/** What Horizon says of a contract call that moved money. */
const contractCall = (...changes: object[]) => ({
  type: 'invoke_host_function',
  asset_balance_changes: changes.map((fields) => ({
    type: 'transfer',
    from: PAYER,
    to: PAY_TO,
    amount: '0.6750000',
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: USDC_ISSUER,
    ...fields,
  })),
});

/** Horizon has one transaction, which did these operations. */
function horizon(chain: FakeChain, operations: object[], successful = true): void {
  chain.http.on('GET', HORIZON, () => json({ successful, source_account: 'GRELAYER' }));
  chain.http.on('GET', /\/operations/, () => json({ _embedded: { records: operations } }));
}

describe('what counts as a payment', () => {
  const found = (operation: object, least = 0.45) => transferToRecipient(operation, PAY_TO, least, 'USDC');

  it('is a transfer to us of at least the price', () => {
    expect(found(contractCall({}))).toEqual({ amount: 0.675, payer: PAYER });
    expect(found(contractCall({ amount: '0.4500000' }))).toEqual({ amount: 0.45, payer: PAYER });
    expect(found(contractCall({ to: 'CSOMEONEELSE', amount: '99' }, { amount: '0.5000000' }))).toEqual({ amount: 0.5, payer: PAYER });
    expect(found(payment())).toEqual({ amount: 0.675, payer: PAYER });
  });

  it.each([
    ['to somebody else', contractCall({ to: 'CSOMEONEELSE' })],
    ['below the price', contractCall({ amount: '0.1000000' })],
    ['of another asset', contractCall({ asset_code: 'SCAM' })],
    ['that was minted', contractCall({ type: 'mint' })],
    ['without an amount', contractCall({ amount: null })],
    ['with an empty amount', contractCall({ amount: '' })],
    ['classic, below the price', payment({ amount: '0.01' })],
    ['of another kind', { type: 'create_account' }],
  ])('is not one %s', (_, operation) => {
    expect(found(operation)).toBeNull();
  });
});

describe('a payment read from Horizon', () => {
  const read = (chain: FakeChain, x402: ReturnType<typeof x402Unit>['x402'], operations: object[], successful = true) => {
    horizon(chain, operations, successful);
    return x402.verifyTxOnHorizon('tx', PAY_TO, '0.45');
  };

  it('is of the account the money left, not of who sent the transaction', async () => {
    const { chain, x402 } = x402Unit();
    expect(await read(chain, x402, [contractCall({})])).toEqual({ success: true, txHash: 'tx', nonce: 'tx', wallet_address: PAYER, amount_paid: '0.6750000' });
    expect((await read(chain, x402, [payment()])).success).toBe(true);
  });

  it('needs a transfer of the real USDC that went through', async () => {
    const { chain, x402 } = x402Unit();
    // Anybody can issue something called USDC.
    expect((await read(chain, x402, [payment({ asset_issuer: PAYER })])).success).toBe(false);
    expect((await read(chain, x402, [{ type: 'invoke_contract', address: PAY_TO, function_name: 'create_escrow' }])).success).toBe(false);
    expect((await read(chain, x402, [payment()], false)).success).toBe(false);
    chain.http.on('GET', HORIZON, () => new Response(null, { status: 404 }));
    expect((await x402.verifyTxOnHorizon('nothing', PAY_TO, '0.45')).success).toBe(false);
  });
});

describe('the gate', () => {
  const NAMED = header({ txHash: 'tx', task_id: 'own' });
  const gate = (x402: ReturnType<typeof x402Unit>['x402'], signature: string | undefined, callerWallet: string | null = PAYER, estimate = null as Parameters<typeof x402.gate>[3]) =>
    x402.gate(signature, '0.01', PAY_TO, estimate, { callerWallet });

  it('asks for the price, or for what the job is estimated to cost', async () => {
    const { x402, settings } = x402Unit();
    await expect(gate(x402, undefined)).rejects.toMatchObject({ code: 'payment_required', data: { quote: { price: '0.01', payTo: PAY_TO, network: settings.x402.network } } });
    const estimate = async () => ({ estimated_cost: '0.1', rate_breakdown: [] });
    await expect(gate(x402, undefined, PAYER, estimate)).rejects.toMatchObject({ data: { quote: { price: '0.15', estimated_cost: '0.1', budget_ceiling: '0.15' } } });
    const broken = async () => Promise.reject(new Error('the registry is down'));
    await expect(gate(x402, undefined, PAYER, broken)).rejects.toMatchObject({ data: { quote: { price: '0.01' } } });
  });

  it('takes a payment once', async () => {
    const { x402 } = x402Unit();
    vi.spyOn(x402, 'callFacilitatorVerify').mockResolvedValue({ success: true, txHash: 'tx', nonce: 'tx', wallet_address: PAYER });
    expect(await gate(x402, NAMED)).toMatchObject({ escrowTaskId: 'own', walletAddress: PAYER, txHash: 'tx' });
    await expect(gate(x402, NAMED)).rejects.toMatchObject({ code: 'payment_replayed' });
  });

  it('keeps the payment of somebody else good for them', async () => {
    const { x402 } = x402Unit();
    const verify = vi.spyOn(x402, 'callFacilitatorVerify').mockResolvedValue({ success: true, txHash: 'tx', nonce: 'tx', wallet_address: PAYER });
    await expect(gate(x402, NAMED, newWallet())).rejects.toMatchObject({ code: 'payer_mismatch' });
    expect(await gate(x402, NAMED)).toMatchObject({ walletAddress: PAYER });
    verify.mockResolvedValue({ success: true, txHash: 'other' });
    await expect(gate(x402, NAMED)).rejects.toMatchObject({ code: 'payer_unknown' });
  });

  it('refuses what is not a payment', async () => {
    const { x402 } = x402Unit();
    vi.spyOn(x402, 'callFacilitatorVerify').mockResolvedValue({ success: false });
    await expect(gate(x402, NAMED)).rejects.toMatchObject({ code: 'payment_rejected' });
    await expect(gate(x402, 'not-base64-!!!')).rejects.toMatchObject({ code: 'payment_malformed' });
  });

  it('reads the transaction itself when the facilitator does not answer', async () => {
    skipWaits();
    const { chain, x402 } = x402Unit();
    vi.spyOn(x402, 'callFacilitatorVerify').mockRejectedValue(new Error('the facilitator is down'));
    await expect(gate(x402, header({ sig: 'nothing else' }))).rejects.toMatchObject({ code: 'payment_unverified' });
    horizon(chain, []);
    await expect(gate(x402, NAMED)).rejects.toMatchObject({ code: 'payment_rejected' });
    horizon(chain, [payment()]);
    expect(await gate(x402, NAMED)).toMatchObject({ walletAddress: PAYER });
  });

  it('charges nothing when payments are off', async () => {
    const { x402 } = x402Unit({ X402_ENABLED: 'false' });
    expect(await gate(x402, undefined)).toBeNull();
  });
});

it('a price becomes base units, rounded up', () => {
  expect(quoteToUnits('0.45')).toBe(4_500_000n);
  expect(quoteToUnits('1')).toBe(10_000_000n);
  expect(quoteToUnits('0.00000001')).toBe(1n);
  expect(quoteToUnits('1e-07')).toBe(1n);
});
