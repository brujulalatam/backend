// Port of agent/tests/test_multisig_unsigned.py.
import { Keypair } from '@stellar/stellar-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeError } from '@/marketplace/common/py';
import type { MarketplaceSettings } from '@/marketplace/config/settings';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import type { FakeChain } from '@test/marketplace/support/app';
import { account, decodeTx, fakeChain, restoreAfterEach, simSuccess } from '@test/marketplace/stellar/helpers';

/**
 * On mainnet the orchestrator is a 2-of-3 multisig account, not a single hot
 * key. Operations like refund / settle must build an unsigned XDR for offline
 * co-signing instead of signing with a single env-var secret.
 */

// The public key does not need to exist on-chain: getAccount is faked.
const FAKE_ORCH_PUBKEY = Keypair.random().publicKey();
const FAKE_TASK_ID = 'task-multisig-test';
const ESCROW = 'CAFERYYMP63F2TW7UZTOVG3RMKXSUSJBDWD3EK33UYX3PFK42H45272A';

let chain: FakeChain;
let settings: MarketplaceSettings;
let client: EscrowClient;

restoreAfterEach();

/** The `mock_soroban_server` fixture: an account, a successful simulation, no network. */
beforeEach(() => {
  ({ chain, settings } = fakeChain());
  client = new EscrowClient(chain, settings);
  chain.rpcStub.getAccount.mockResolvedValue(account(FAKE_ORCH_PUBKEY, '1'));
  chain.rpcStub.simulateTransaction.mockResolvedValue(simSuccess(undefined, '100'));
});

it('builds an unsigned refund with no signatures', async () => {
  const result = await client.buildUnsignedRefund(FAKE_ORCH_PUBKEY, FAKE_TASK_ID, ESCROW);
  expect(result).toHaveProperty('unsigned_xdr');
  const envelope = decodeTx(result.unsigned_xdr as string, settings.stellar.passphrase);
  expect(envelope.signatures, `unsigned XDR must have no signatures, got ${envelope.signatures.length}`).toEqual([]);
});

it('builds an unsigned settle with no signatures', async () => {
  const result = await client.buildUnsignedSettle(FAKE_ORCH_PUBKEY, FAKE_TASK_ID, 500_000, ESCROW);
  const envelope = decodeTx(result.unsigned_xdr as string, settings.stellar.passphrase);
  expect(envelope.signatures).toEqual([]);
});

it('builds an unsigned settle_team with no signatures', async () => {
  const splits: [string, number][] = [
    [Keypair.random().publicKey(), 100_000],
    [Keypair.random().publicKey(), 200_000],
  ];
  const result = await client.buildUnsignedSettleTeam(FAKE_ORCH_PUBKEY, FAKE_TASK_ID, splits, ESCROW);
  const envelope = decodeTx(result.unsigned_xdr as string, settings.stellar.passphrase);
  expect(envelope.signatures).toEqual([]);
});

describe('signing mode', () => {
  it('external mode blocks auto-signing', async () => {
    // ORCHESTRATOR_SIGNING_MODE=external must make refundEscrow refuse to autosign.
    vi.stubEnv('ORCHESTRATOR_SIGNING_MODE', 'external');
    const call = client.refundEscrow(Keypair.random(), FAKE_TASK_ID);
    await expect(call).rejects.toThrow(RuntimeError);
    await expect(call).rejects.toThrow(/external/);
  });

  it('the default mode still auto-signs', async () => {
    // waitForConfirmation=false skips the poll loop, leaving status SUBMITTED,
    // which is enough to prove auto-signing was not blocked.
    vi.stubEnv('ORCHESTRATOR_SIGNING_MODE', undefined);
    const fakeKp = Keypair.random();
    chain.rpcStub.sendTransaction.mockResolvedValue({ hash: 'fake-tx-hash' });
    chain.rpcStub.getAccount.mockResolvedValue(account(fakeKp.publicKey(), '1'));

    const result = await client.refundEscrow(fakeKp, FAKE_TASK_ID, {
      escrowContract: 'CAMPNA3TNE23UYM5WSTXHQWA5HGU7HL6M2T64R5VNQT5PJS6UBIXOCCO',
      waitForConfirmation: false,
    });
    expect(result).toEqual({ hash: 'fake-tx-hash', status: 'SUBMITTED', error: null });
  });
});
