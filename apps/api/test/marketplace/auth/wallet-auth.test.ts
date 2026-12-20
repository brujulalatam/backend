import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { SEP53_PREFIX, sep53Digest, verifyWalletSignature } from '@/marketplace/auth/wallet-signature';
import { json } from '@test/marketplace/support/app';
import { sep53Sign, x402Unit } from '@test/marketplace/auth/helpers';

/**
 * Port of agent/tests/test_wallet_auth.py: the payer binding of the Horizon
 * fallback (`X402Service.verifyTxOnHorizon`, ex `_verify_tx_on_horizon`) and
 * the SEP-53 sign-in signature (`verifyWalletSignature`, `sep53Digest`).
 * The patched `httpx.AsyncClient` becomes routes on the fake chain's fetch.
 */
const HORIZON = 'https://horizon-testnet.stellar.org';

describe('extract the wallet from a Horizon transaction', () => {
  it('binds the debited account, not the submitter, and reads the amount from Horizon', async () => {
    const { chain, x402 } = x402Unit();
    chain.http.on('GET', `${HORIZON}/transactions/tx_abc`, () =>
      json({ successful: true, source_account: 'GABCDEFG12345', hash: 'tx_abc' }),
    );
    // A Soroban escrow creation as Horizon reports it: `invoke_host_function`,
    // with what moved in `asset_balance_changes`.
    chain.http.on('GET', `${HORIZON}/transactions/tx_abc/operations`, () =>
      json({
        _embedded: {
          records: [
            {
              type: 'invoke_host_function',
              type_i: 24,
              asset_balance_changes: [
                {
                  asset_type: 'credit_alphanum4',
                  asset_code: 'USDC',
                  // The issuer of X402_USDC_ADDRESS in the suite's environment: Horizon payments must move that token.
                  asset_issuer: 'GAT6TN4C2ECKUMKZTTRQS65RATLH7W7FG3UYPBQEWTEWL5PET2WR3F6X',
                  type: 'transfer',
                  from: 'GPAYER',
                  to: 'GESCROW',
                  amount: '1.0000000',
                },
              ],
            },
          ],
        },
      }),
    );

    const result = await x402.verifyTxOnHorizon('tx_abc', 'GESCROW', '1.00');

    expect(result.success).toBe(true);
    expect(result.wallet_address).toBe('GPAYER');
    expect(result.txHash).toBe('tx_abc');
    expect(result.amount_paid).toBe('1.0000000');
  });

  it('returns no wallet for a failed transaction', async () => {
    const { chain, x402 } = x402Unit();
    chain.http.on('GET', HORIZON, () => json({ successful: false }));
    const result = await x402.verifyTxOnHorizon('tx_fail', 'GESCROW', '1.00');
    expect(result.success).toBe(false);
  });

  it('returns not found on a 404', async () => {
    const { chain, x402 } = x402Unit();
    chain.http.on('GET', HORIZON, () => new Response(null, { status: 404 }));
    const result = await x402.verifyTxOnHorizon('nonexistent', 'GESCROW', '1.00');
    expect(result.success).toBe(false);
  });
});

describe('wallet signature verification (SEP-53, not raw bytes)', () => {
  it('accepts a valid SEP-53 signature', () => {
    const kp = Keypair.random();
    const challenge = 'test-challenge-123';
    const signature = sep53Sign(kp, challenge).toString('hex');
    expect(verifyWalletSignature(kp.publicKey(), challenge, signature)).toBe(true);
  });

  it('accepts a base64 signature', () => {
    // SEP-43 does not pin an encoding for signMessage and wallets differ.
    const kp = Keypair.random();
    const challenge = 'test-challenge-b64';
    const signature = sep53Sign(kp, challenge).toString('base64');
    expect(verifyWalletSignature(kp.publicKey(), challenge, signature)).toBe(true);
  });

  it('rejects a raw signature over the challenge', () => {
    // No domain separation: exactly what SEP-53 exists to prevent.
    const kp = Keypair.random();
    const challenge = 'test-challenge-raw';
    const unframed = Buffer.from(kp.sign(Buffer.from(challenge))).toString('hex');
    expect(verifyWalletSignature(kp.publicKey(), challenge, unframed)).toBe(false);
  });

  it('rejects the wrong key', () => {
    const kp = Keypair.random();
    const wrong = Keypair.random();
    const challenge = 'test-challenge-456';
    const signature = sep53Sign(kp, challenge).toString('hex');
    expect(verifyWalletSignature(wrong.publicKey(), challenge, signature)).toBe(false);
  });

  it('rejects a signature made for another challenge', () => {
    const kp = Keypair.random();
    const signature = sep53Sign(kp, 'challenge-one').toString('hex');
    expect(verifyWalletSignature(kp.publicKey(), 'challenge-two', signature)).toBe(false);
  });

  it('rejects a tampered signature', () => {
    const kp = Keypair.random();
    expect(verifyWalletSignature(kp.publicKey(), 'test-challenge-789', 'deadbeef'.repeat(16))).toBe(false);
  });

  it('rejects an empty challenge', () => {
    const kp = Keypair.random();
    expect(verifyWalletSignature(kp.publicKey(), '', 'aabb')).toBe(false);
  });

  it('returns false on malformed inputs rather than throwing', () => {
    const kp = Keypair.random();
    const good = sep53Sign(kp, 'c').toString('hex');
    expect(verifyWalletSignature('not-a-key', 'c', good)).toBe(false);
    expect(verifyWalletSignature(kp.publicKey(), 'c', 'zz zz')).toBe(false);
    expect(verifyWalletSignature(kp.publicKey(), 'c', 'aabb')).toBe(false); // too short
    expect(verifyWalletSignature('', 'c', good)).toBe(false);
  });
});

describe('SEP-53 digest', () => {
  it('uses the prefix the spec fixes', () => {
    expect(SEP53_PREFIX.equals(Buffer.from('Stellar Signed Message:\n'))).toBe(true);
  });

  it('matches the spec construction', () => {
    const expected = createHash('sha256')
      .update(Buffer.concat([SEP53_PREFIX, Buffer.from('hello')]))
      .digest();
    expect(sep53Digest('hello').equals(expected)).toBe(true);
    expect(sep53Digest(Buffer.from('hello')).equals(expected)).toBe(true);
    expect(expected.length).toBe(32);
  });
});
