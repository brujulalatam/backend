import { Account, type Transaction, TransactionBuilder, type xdr } from '@stellar/stellar-sdk';
import { afterEach, vi } from 'vitest';
import { loadMarketplaceSettings, type MarketplaceSettings } from '@/marketplace/config/settings';
import { BASE_ENV, FakeChain } from '@test/support/app';

/** Settings of the suite (testnet, the default escrow contract) with `env` layered over `BASE_ENV`. */
export function testSettings(env: Record<string, string | undefined> = {}): MarketplaceSettings {
  return loadMarketplaceSettings({ ...BASE_ENV, ...env });
}

/** A `FakeChain` plus the settings it was built with. */
export function fakeChain(env: Record<string, string | undefined> = {}): {
  chain: FakeChain;
  settings: MarketplaceSettings;
} {
  const settings = testSettings(env);
  return { chain: new FakeChain(settings), settings };
}

/** What `getAccount` answers. */
export function account(publicKey: string, sequence = '1'): Account {
  return new Account(publicKey, sequence);
}

/** The transaction inside an envelope. */
export function decodeTx(envelopeXdr: string, passphrase: string): Transaction {
  return TransactionBuilder.fromXDR(envelopeXdr, passphrase) as Transaction;
}

/** The contract function and arguments of a single-operation invoke transaction. */
export function invokedCall(tx: Transaction): { fn: string; args: xdr.ScVal[] } {
  const op = tx.operations[0];
  if (!op || op.type !== 'invokeHostFunction') throw new Error(`not an invoke: ${op?.type}`);
  const func = op.func;
  if (func.type !== 'hostFunctionTypeInvokeContract') throw new Error(`not a contract call: ${func.type}`);
  return { fn: func.invokeContract.functionName.toString(), args: [...func.invokeContract.args] };
}

/** Restore stubbed env vars and spies after every test of the file. */
export function restoreAfterEach(): void {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
}
