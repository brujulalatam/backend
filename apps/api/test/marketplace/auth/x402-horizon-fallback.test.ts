import { describe, expect, it } from 'vitest';
import { json, type FakeChain } from '@test/marketplace/support/app';
import { x402Unit } from '@test/marketplace/auth/helpers';

/**
 * Port of agent/tests/test_x402_horizon_fallback.py: the Horizon fallback
 * (`X402Service.verifyTxOnHorizon`) accepts only a settled transfer to the
 * recipient; bare contract invocations do not count. The fake `httpx` client
 * becomes routes on the fake chain's fetch.
 */
const HORIZON = 'https://horizon-testnet.stellar.org';
const PAY_TO = 'GESCROW00000000000000000000000000000000000000000000000000';
/** The issuer behind X402_USDC_ADDRESS in BASE_ENV (its Stellar Asset Contract on testnet). */
const USDC_ISSUER = 'GAT6TN4C2ECKUMKZTTRQS65RATLH7W7FG3UYPBQEWTEWL5PET2WR3F6X';

/** Every GET answers 200: `/operations` with `ops`, anything else with the transaction. */
function mockHorizon(chain: FakeChain, txSuccess: boolean, ops: Record<string, unknown>[]): void {
  chain.http.on('GET', HORIZON, () => json({ successful: txSuccess, source_account: 'Gattacker' }));
  chain.http.on('GET', /\/operations/, () => json({ _embedded: { records: ops } }));
}

describe('Horizon fallback', () => {
  it('accepts a classic payment to the right recipient', async () => {
    const { chain, x402 } = x402Unit();
    mockHorizon(chain, true, [{ type: 'payment', to: PAY_TO, amount: '0.10', asset_code: 'USDC', asset_issuer: USDC_ISSUER }]);
    const result = await x402.verifyTxOnHorizon('tx-hash-1', PAY_TO, '0.10', 'USDC');
    expect(result.success).toBe(true);
    expect(result.txHash).toBe('tx-hash-1');
  });

  it('rejects an invoke_contract op on the expected address, even when successful', async () => {
    // Horizon's JSON args are not trustworthy without ScVal decoding.
    const { chain, x402 } = x402Unit();
    mockHorizon(chain, true, [{ type: 'invoke_contract', address: PAY_TO, function_name: 'create_escrow' }]);
    const result = await x402.verifyTxOnHorizon('tx-hash-2', PAY_TO, '0.10', 'USDC');
    expect(result.success).toBe(false);
  });

  it("rejects an invoke_contract op on an attacker's contract", async () => {
    const { chain, x402 } = x402Unit();
    const attacker = 'CATTACKER000000000000000000000000000000000000000000000000';
    mockHorizon(chain, true, [{ type: 'invoke_contract', address: attacker, function_name: 'noop' }]);
    const result = await x402.verifyTxOnHorizon('tx-hash-3', PAY_TO, '0.10', 'USDC');
    expect(result.success).toBe(false);
  });

  it('rejects an invoke_host_function op without a recorded transfer', async () => {
    const { chain, x402 } = x402Unit();
    mockHorizon(chain, true, [{ type: 'invoke_host_function', function: 'HostFunctionTypeInvokeContract' }]);
    const result = await x402.verifyTxOnHorizon('tx-hash-4', PAY_TO, '0.10', 'USDC');
    expect(result.success).toBe(false);
  });

  it('rejects a look-alike "USDC" from another issuer', async () => {
    const { chain, x402 } = x402Unit();
    const fake = 'GCKRS77C3OEUFPE4UEDYPPVS2I7357QNCBUMYTJDLR5PNQNBU2S26RNL';
    mockHorizon(chain, true, [{ type: 'payment', to: PAY_TO, amount: '0.10', asset_code: 'USDC', asset_issuer: fake }]);
    const result = await x402.verifyTxOnHorizon('tx-hash-6', PAY_TO, '0.10', 'USDC');
    expect(result.success).toBe(false);
  });

  it('rejects a failed transaction', async () => {
    const { chain, x402 } = x402Unit();
    mockHorizon(chain, false, [{ type: 'payment', to: PAY_TO, amount: '0.10', asset_code: 'USDC', asset_issuer: USDC_ISSUER }]);
    const result = await x402.verifyTxOnHorizon('tx-hash-5', PAY_TO, '0.10', 'USDC');
    expect(result.success).toBe(false);
  });
});
