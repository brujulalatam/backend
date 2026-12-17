import { describe, expect, it } from 'vitest';
import { loadStellarSettings, loadX402Settings } from '@/marketplace/config/settings';
import { transferToRecipient } from '@/marketplace/x402/x402.service';

/**
 * Port of agent/tests/test_x402_hardening.py: amounts come from the chain,
 * not from the caller (`transferToRecipient`, ex `_transfer_to_recipient`),
 * and network settings that contradict each other refuse to start (the
 * module reloads of stellar_config / x402_config become explicit calls to
 * `loadStellarSettings` / `loadX402Settings` with the patched environment).
 */
const ESCROW = 'CAMPNA3TNE23UYM5WSTXHQWA5HGU7HL6M2T64R5VNQT5PJS6UBIXOCCO';
const PAYER = 'GCKRS77C3OEUFPE4UEDYPPVS2I7357QNCBUMYTJDLR5PNQNBU2S26RNL';

type BalanceChange = { type?: string; to?: string; from?: string; asset_code?: string; amount?: string };

/** An `invoke_host_function` operation as Horizon reports it. */
function sorobanOp({
  to = ESCROW,
  amount = '0.6750000' as string | null,
  asset = 'USDC',
  kind = 'transfer',
} = {}): { type: string; type_i: number; asset_balance_changes: BalanceChange[] } {
  return {
    type: 'invoke_host_function',
    type_i: 24,
    asset_balance_changes: [
      // `amount: null` reproduces the Python test's `amount=None`.
      { asset_type: 'credit_alphanum4', asset_code: asset, type: kind, from: PAYER, to, amount } as BalanceChange,
    ],
  };
}

/** A classic payment operation. */
function paymentOp({ to = ESCROW, amount = '0.6750000', asset = 'USDC' } = {}) {
  return { type: 'payment', from: PAYER, to, amount, asset_code: asset };
}

describe('Soroban escrow payments', () => {
  it('accepts a Soroban transfer into the escrow', () => {
    const found = transferToRecipient(sorobanOp(), ESCROW, 0.45, 'USDC');
    expect(found).not.toBeNull();
    expect(found?.amount).toBeCloseTo(0.675);
    expect(found?.payer).toBe(PAYER);
  });

  it('rejects a transfer to someone else', () => {
    const other = 'CBOTHERCONTRACTADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
    expect(transferToRecipient(sorobanOp({ to: other }), ESCROW, 0.45, 'USDC')).toBeNull();
  });

  it('rejects an amount below what was quoted', () => {
    expect(transferToRecipient(sorobanOp({ amount: '0.1000000' }), ESCROW, 0.45, 'USDC')).toBeNull();
  });

  it('accepts exactly the quoted amount', () => {
    expect(transferToRecipient(sorobanOp({ amount: '0.4500000' }), ESCROW, 0.45, 'USDC')).not.toBeNull();
  });

  it('rejects a different asset', () => {
    expect(transferToRecipient(sorobanOp({ asset: 'SCAM' }), ESCROW, 0.45, 'USDC')).toBeNull();
  });

  it('ignores balance changes that are not transfers', () => {
    expect(transferToRecipient(sorobanOp({ kind: 'mint' }), ESCROW, 0.45, 'USDC')).toBeNull();
  });

  it('does not treat a malformed amount as zero', () => {
    expect(transferToRecipient(sorobanOp({ amount: '' }), ESCROW, 0.45, 'USDC')).toBeNull();
    expect(transferToRecipient(sorobanOp({ amount: null }), ESCROW, 0.45, 'USDC')).toBeNull();
  });

  it('picks the matching transfer out of several', () => {
    const op = sorobanOp();
    op.asset_balance_changes = [
      { type: 'transfer', asset_code: 'USDC', from: PAYER, to: 'CBSOMEONEELSE', amount: '99' },
      { type: 'transfer', asset_code: 'USDC', from: PAYER, to: ESCROW, amount: '0.5000000' },
    ];
    const found = transferToRecipient(op, ESCROW, 0.45, 'USDC');
    expect(found).not.toBeNull();
    expect(found?.amount).toBeCloseTo(0.5);
  });
});

describe('classic payments', () => {
  it('accepts a classic payment', () => {
    const found = transferToRecipient(paymentOp(), ESCROW, 0.45, 'USDC');
    expect(found).not.toBeNull();
    expect(found?.payer).toBe(PAYER);
  });

  it('rejects an underpaying classic payment', () => {
    expect(transferToRecipient(paymentOp({ amount: '0.01' }), ESCROW, 0.45, 'USDC')).toBeNull();
  });

  it('ignores unrelated operation types', () => {
    expect(transferToRecipient({ type: 'create_account' }, ESCROW, 0.0, 'USDC')).toBeNull();
  });
});

describe('network guards', () => {
  it('mainnet requires an explicit opt-in', () => {
    const env = {
      STELLAR_NETWORK: 'public',
      X402_ENABLED: 'true',
      X402_ALLOW_MAINNET: 'false',
      X402_USDC_ADDRESS: 'C' + 'A'.repeat(55),
      X402_ESCROW_CONTRACT: 'C' + 'B'.repeat(55),
    };
    const stellar = loadStellarSettings(env);
    expect(() => loadX402Settings(stellar, env)).toThrow(/X402_ALLOW_MAINNET/);
  });

  it('contradicting network settings refuse to start', () => {
    // Reading testnet Horizon while advertising mainnet in the 402 is how a
    // testnet payment gets honoured as a real one.
    const env = { STELLAR_NETWORK: 'testnet', X402_NETWORK: 'stellar:mainnet', X402_ENABLED: 'true' };
    const stellar = loadStellarSettings(env);
    expect(() => loadX402Settings(stellar, env)).toThrow(/contradicts/);
  });

  it('the testnet default starts cleanly', () => {
    const env = { STELLAR_NETWORK: 'testnet' };
    const x402 = loadX402Settings(loadStellarSettings(env), env);
    expect(x402.network).toBe('stellar:testnet');
    expect(x402.isMainnet).toBe(false);
  });
});
