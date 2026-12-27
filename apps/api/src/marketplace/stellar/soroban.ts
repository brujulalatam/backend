import { attempt } from '@brujula/http';
import {
  Account,
  Keypair,
  Operation,
  rpc,
  type Transaction,
  TransactionBuilder,
  xdr,
  Address,
  nativeToScVal,
  scValToNative,
} from '@stellar/stellar-sdk';
import { errorMessage, errorWithType, RuntimeError, sleep } from '@/marketplace/common/py';
import type { SorobanRpc } from '@/marketplace/stellar/chain';

/**
 * Soroban helpers shared by the registry, escrow, evidence and identity
 * clients: transaction building, read-only simulation, assembly and the
 * confirmation poll. They mirror the py-stellar-sdk calls of the original
 * (`append_invoke_contract_function_op`, `simulate_transaction`,
 * `prepare_transaction(tx, sim)`), including fees and timeouts.
 */

export interface TxConfirmation {
  status: 'SUCCESS' | 'FAILED' | 'TIMEOUT';
  error: string | null;
}

export interface TxSubmission {
  hash: string | null;
  status: string;
  error: string | null;
}

export const ScVal = {
  string: (value: string): xdr.ScVal => xdr.ScVal.scvString(value),
  address: (value: string): xdr.ScVal => new Address(value).toScVal(),
  i128: (value: number | bigint): xdr.ScVal => nativeToScVal(BigInt(value), { type: 'i128' }),
  u64: (value: number | bigint): xdr.ScVal => nativeToScVal(BigInt(value), { type: 'u64' }),
  u32: (value: number): xdr.ScVal => xdr.ScVal.scvU32(value),
  bool: (value: boolean): xdr.ScVal => xdr.ScVal.scvBool(value),
  bytes: (value: Buffer): xdr.ScVal => xdr.ScVal.scvBytes(value),
  vec: (values: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(values),
  /** A struct: a map keyed by field-name symbols, sorted as Soroban requires. */
  struct: (fields: Record<string, xdr.ScVal>): xdr.ScVal =>
    xdr.ScVal.scvMap(
      Object.keys(fields)
        .sort()
        .map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key] as xdr.ScVal })),
    ),
};

export function buildInvokeTx(options: {
  source: Account;
  passphrase: string;
  contractId: string;
  fn: string;
  params?: xdr.ScVal[];
  baseFee: number;
  timeout: number;
}): Transaction {
  return new TransactionBuilder(options.source, {
    fee: String(options.baseFee),
    networkPassphrase: options.passphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: options.contractId,
        function: options.fn,
        args: options.params ?? [],
      }),
    )
    .setTimeout(options.timeout)
    .build();
}

/** The simulation's error text, or null when it succeeded. */
export function simulationError(sim: rpc.Api.SimulateTransactionResponse): string | null {
  return rpc.Api.isSimulationError(sim) ? String(sim.error) : null;
}

/** The first result of a successful simulation, or null when it returned none. */
export function simulationResult(sim: rpc.Api.SimulateTransactionResponse): xdr.ScVal | null {
  if (rpc.Api.isSimulationError(sim)) return null;
  const result = (sim as rpc.Api.SimulateTransactionSuccessResponse).result;
  return result ? result.retval : null;
}

/** `server.prepare_transaction(tx, sim)`: apply the simulation's footprint, auth and fees. */
export function assemble(tx: Transaction, sim: rpc.Api.SimulateTransactionResponse): Transaction {
  return rpc.assembleTransaction(tx, sim).build();
}

/** A read with no signer: random source account at sequence 0, as the registry reads do. */
export function throwawayAccount(publicKey: string): Account {
  return new Account(publicKey, '0');
}

/**
 * Poll `getTransaction(hash)` until it is terminal. Returns SUCCESS, FAILED
 * (with the result XDR as the error) or TIMEOUT (with the last poll error).
 */
export async function waitForTxConfirmation(
  server: SorobanRpc,
  txHash: string,
  timeoutSeconds = 30,
  pollIntervalSeconds = 1,
): Promise<TxConfirmation> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    const resp = await server.getTransaction(txHash).catch((error: unknown) => {
      lastError = errorWithType(error);
      return null;
    });
    const status = String(resp?.status).toUpperCase();
    if (status === 'SUCCESS') return { status: 'SUCCESS', error: null };
    if (status === 'FAILED') {
      const failed = resp as rpc.Api.GetFailedTransactionResponse;
      return { status: 'FAILED', error: attempt(() => failed.resultXdr.toXDR('base64')) ?? 'tx failed' };
    }
    await sleep(pollIntervalSeconds * 1000);
  }
  return { status: 'TIMEOUT', error: lastError ?? `no terminal status in ${timeoutSeconds.toFixed(1)}s` };
}

/** Simulate a signer-less read and return its result; throws on a simulation error. */
export async function simulateRead(
  server: SorobanRpc,
  passphrase: string,
  source: Account,
  contractId: string,
  fn: string,
  params: xdr.ScVal[],
  options: { baseFee?: number; timeout?: number; errorPrefix?: string } = {},
): Promise<xdr.ScVal | null> {
  const tx = buildInvokeTx({
    source,
    passphrase,
    contractId,
    fn,
    params,
    baseFee: options.baseFee ?? 100,
    timeout: options.timeout ?? 30,
  });
  const sim = await server.simulateTransaction(tx);
  const error = simulationError(sim);
  if (error) throw new RuntimeError(`${options.errorPrefix ?? 'Soroban simulate error'}: ${error}`);
  return simulationResult(sim);
}

/** What an address holds of a token, or null when it has no trustline (or no account) to hold it with. */
export async function tokenBalance(server: SorobanRpc, passphrase: string, token: string, address: string): Promise<bigint | null> {
  const source = throwawayAccount(Keypair.random().publicKey());
  const value = await simulateRead(server, passphrase, source, token, 'balance', [ScVal.address(address)]).catch((error: unknown) => {
    // The token contract refused; anything else is the network failing, which must not read as "no trustline".
    if (/Error\(Contract, #\d+\)/.test(errorMessage(error))) return null;
    throw error;
  });
  return value ? BigInt(scValToNative(value) as bigint | number) : null;
}

/** Sign with `signer`, send, and optionally wait for the confirmation poll. */
export async function signAndSend(
  server: SorobanRpc,
  tx: Transaction,
  signer: Keypair,
  waitForConfirmation = true,
): Promise<TxSubmission> {
  tx.sign(signer);
  const resp = await server.sendTransaction(tx);
  const hash = resp.hash;
  if (!waitForConfirmation) return { hash, status: 'SUBMITTED', error: null };
  const confirmation = await waitForTxConfirmation(server, hash);
  return { hash, status: confirmation.status, error: confirmation.error };
}
