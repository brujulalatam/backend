import { Inject, Injectable } from '@nestjs/common';
import { ApiError, attempt } from '@brujula/http';
import {
  Account,
  Address,
  contract,
  FeeBumpTransaction,
  inspectAuthEntry,
  Keypair,
  Operation,
  rpc,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from '@stellar/stellar-sdk';
import { errorWithType, RuntimeError } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { StellarChain } from '@/marketplace/stellar/chain';
import { buildInvokeTx, waitForTxConfirmation } from '@/marketplace/stellar/soroban';
import { ESCROW_V2_SPEC, REGISTRY_V2_SPEC } from '@/marketplace/stellar/v2/specs.generated';

/**
 * Calls to the v2 contracts (contracts/tool-registry-v2 and contracts/usdc-escrow-v2), encoded and decoded with
 * the interface of the deployed wasm (`specs.generated.ts`).
 *
 * The API builds unsigned transactions for wallets to sign and relays signed ones; it signs only with keys that
 * cannot move escrowed money (a keeper that pays fees for permissionless calls, and agents' delivery keys, which
 * the escrow accepts for `submit` only).
 */
export type ContractKind = 'escrow' | 'registry';

export const ESCROW_SPEC = new contract.Spec(ESCROW_V2_SPEC);
export const REGISTRY_SPEC = new contract.Spec(REGISTRY_V2_SPEC);

const BASE_FEE = 1_000;
const TX_TIMEOUT_SECONDS = 300;
/** Any funded-or-not account works as the source of a read-only simulation. */
const READ_SOURCE = Keypair.random().publicKey();

export class ContractCallError extends RuntimeError {
  override name = 'ContractCallError';

  constructor(
    message: string,
    /** The contract's error name (for example `AboveMaxPrice`) when the failure is one of its own errors. */
    readonly contractError: string | null = null,
  ) {
    super(message);
  }
}

export interface UnsignedCall {
  /** Base64 transaction envelope, simulated and assembled (footprint, resource fee, auth entries). */
  xdr: string;
  contract_id: string;
  function: string;
  source: string;
  network_passphrase: string;
  /**
   * Addresses other than the source that must sign an authorization entry of this transaction before it is
   * sent (for example the agents' owners in `settle_mutual`).
   */
  other_signers: string[];
}

export interface SentCall {
  hash: string;
  status: 'SUCCESS' | 'FAILED' | 'TIMEOUT';
  error: string | null;
  /** The function's return value, decoded, when the call succeeded. */
  result?: unknown;
}

/** Map `Error(Contract, #n)` in a simulation or result to the contract's error name. */
export function contractErrorName(kind: ContractKind, message: string): string | null {
  const match = /Error\(Contract, #(\d+)\)/.exec(message);
  if (!match) return null;
  const code = Number(match[1]);
  const spec = kind === 'escrow' ? ESCROW_SPEC : REGISTRY_SPEC;
  const found = spec.errorCases().find((entry) => entry.value === code);
  return found ? String(found.name) : `#${code}`;
}

/** Plain JSON for the API: bigint → decimal string, Buffer → hex, unit enums (`{tag}`) → their name. */
export function toJson(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  if (Array.isArray(value)) return value.map(toJson);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length <= 2 && typeof record.tag === 'string' && (record.values === undefined || keys.length === 1)) {
      return record.tag;
    }
    const out: Record<string, unknown> = {};
    for (const key of keys) out[key] = toJson(record[key]);
    return out;
  }
  return value;
}

@Injectable()
export class ContractsV2 {
  constructor(
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  get passphrase(): string {
    return this.settings.stellar.passphrase;
  }

  configured(): boolean {
    return Boolean(this.settings.escrowV2.escrowContractId && this.settings.escrowV2.registryContractId);
  }

  contractId(kind: ContractKind): string {
    const id =
      kind === 'escrow' ? this.settings.escrowV2.escrowContractId : this.settings.escrowV2.registryContractId;
    if (!id) throw new ApiError('not_configured', { cause: `${kind === 'escrow' ? 'ESCROW_V2_CONTRACT_ID' : 'REGISTRY_V2_CONTRACT_ID'} is not set` });
    return id;
  }

  spec(kind: ContractKind): contract.Spec {
    return kind === 'escrow' ? ESCROW_SPEC : REGISTRY_SPEC;
  }

  /** Simulate a read-only call and decode its result. Contract errors become `ContractCallError`. */
  async read<T = unknown>(kind: ContractKind, fn: string, args: Record<string, unknown> = {}): Promise<T> {
    const tx = buildInvokeTx({
      source: new Account(READ_SOURCE, '0'),
      passphrase: this.passphrase,
      contractId: this.contractId(kind),
      fn,
      params: this.spec(kind).funcArgsToScVals(fn, args),
      baseFee: BASE_FEE,
      timeout: 30,
    });
    const sim = await this.chain
      .rpc()
      .simulateTransaction(tx)
      .catch((cause: unknown) => {
        throw new ApiError('network_unavailable', { cause });
      });
    if (rpc.Api.isSimulationError(sim)) {
      const message = String(sim.error);
      throw new ContractCallError(`${fn} failed: ${message}`, contractErrorName(kind, message));
    }
    const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
    return (retval ? this.decodeResult(kind, fn, retval) : null) as T;
  }

  /** A read whose contract error means "nothing there": null for that error, the value otherwise. */
  readOrNull<T = unknown>(kind: ContractKind, fn: string, args: Record<string, unknown>, notFound: string): Promise<T | null> {
    return this.read<T>(kind, fn, args).catch((error: unknown) => {
      if (error instanceof ContractCallError && error.contractError === notFound) return null;
      throw error;
    });
  }

  private decodeResult(kind: ContractKind, fn: string, retval: xdr.ScVal): unknown {
    const decoded = attempt(() => ({ value: this.spec(kind).funcResToNative(fn, retval) as unknown }));
    if (!decoded) return scValToNative(retval);
    const { value } = decoded;
    // `Result<T, Error>` outputs decode to an `Ok` wrapper.
    if (value && typeof value === 'object' && 'value' in value && typeof (value as { isOk?: unknown }).isOk === 'function') {
      return (value as { value: unknown }).value;
    }
    return value;
  }

  /**
   * Build, simulate and assemble a call from `source` for a wallet to sign. The source account must exist (it
   * pays the fee and its sequence number is used). Throws `ContractCallError` when the simulation fails, with
   * the contract's error name when there is one, so the caller learns why before asking for a signature.
   */
  async build(kind: ContractKind, fn: string, args: Record<string, unknown>, source: string): Promise<UnsignedCall> {
    const account = await this.chain
      .rpc()
      .getAccount(source)
      .catch((error: unknown) => {
        throw new ContractCallError(`The account ${source} does not exist on this network (${errorWithType(error)})`);
      });
    const contractId = this.contractId(kind);
    const tx = buildInvokeTx({
      source: account,
      passphrase: this.passphrase,
      contractId,
      fn,
      params: this.spec(kind).funcArgsToScVals(fn, args),
      baseFee: BASE_FEE,
      timeout: TX_TIMEOUT_SECONDS,
    });
    const sim = await this.chain.rpc().simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      const message = String(sim.error);
      const name = contractErrorName(kind, message);
      throw new ContractCallError(name ? `${fn} would fail: ${name}` : `${fn} would fail: ${message}`, name);
    }
    const assembled = rpc.assembleTransaction(tx, sim).build();
    return {
      xdr: assembled.toXDR(),
      contract_id: contractId,
      function: fn,
      source,
      network_passphrase: this.passphrase,
      other_signers: otherSigners(assembled, source),
    };
  }

  /** Build, sign with `signer` and send a call; waits for the result. */
  async invoke(kind: ContractKind, fn: string, args: Record<string, unknown>, signer: Keypair): Promise<SentCall> {
    const unsigned = await this.build(kind, fn, args, signer.publicKey());
    const tx = TransactionBuilder.fromXDR(unsigned.xdr, this.passphrase) as Transaction;
    tx.sign(signer);
    return this.send(tx, kind, fn);
  }

  /**
   * Check that a signed envelope is a single call to one of the v2 contracts on this network, then send it.
   * Signatures are checked by the network; parsing with this network's passphrase is what makes a testnet
   * envelope unusable on mainnet and the reverse (the signatures cover the network id).
   */
  parseSignedCall(signedXdr: string): { tx: Transaction; kind: ContractKind; fn: string; args: xdr.ScVal[] } {
    const envelope = attempt(() => TransactionBuilder.fromXDR(signedXdr, this.passphrase));
    if (!envelope) throw new ApiError('unknown_transaction');
    if (envelope instanceof FeeBumpTransaction) throw notRelayed('Fee-bump envelopes are not relayed');
    const tx = envelope;
    if (tx.operations.length !== 1) throw notRelayed('The transaction must hold exactly one operation');
    const op = tx.operations[0] as Operation.InvokeHostFunction;
    if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
      throw notRelayed('The operation must invoke a contract function');
    }
    const invoke = op.func.invokeContract;
    const target = Address.fromScAddress(invoke.contractAddress).toString();
    let kind: ContractKind;
    if (target === this.contractId('escrow')) kind = 'escrow';
    else if (target === this.contractId('registry')) kind = 'registry';
    else throw notRelayed('Only calls to the v2 escrow and registry contracts are relayed');
    if (!tx.signatures.length) throw new ApiError('not_signed');
    return { tx, kind, fn: String(invoke.functionName), args: invoke.args };
  }

  /** Send a signed transaction and wait for its result. */
  async send(tx: Transaction, kind: ContractKind, fn: string): Promise<SentCall> {
    const server = this.chain.rpc();
    const resp = await server.sendTransaction(tx);
    if (resp.status === 'ERROR') {
      const detail = resp.errorResult ? resp.errorResult.toXDR('base64') : 'rejected';
      return { hash: resp.hash, status: 'FAILED', error: `Stellar rejected the transaction: ${detail}` };
    }
    const confirmation = await waitForTxConfirmation(server, resp.hash, 60, 1);
    if (confirmation.status !== 'SUCCESS') {
      return { hash: resp.hash, status: confirmation.status, error: confirmation.error };
    }
    // The transaction went through: not being able to read what it returned changes nothing.
    const done = (await server.getTransaction(resp.hash).catch(() => null)) as rpc.Api.GetSuccessfulTransactionResponse | null;
    const returned = done?.returnValue;
    const result = returned && attempt(() => toJson(this.decodeResult(kind, fn, returned)));
    return { hash: resp.hash, status: 'SUCCESS', error: null, result: result ?? undefined };
  }
}

/** A transaction that is not one of ours: this server only sends what it could have prepared. */
const notRelayed = (reason: string) => new ApiError('unknown_transaction', { data: { reason } });

/** Signers of address-credential auth entries other than the source account. */
function otherSigners(tx: Transaction, source: string): string[] {
  const signers = new Set<string>();
  for (const op of tx.operations) {
    if (op.type !== 'invokeHostFunction') continue;
    for (const entry of op.auth ?? []) {
      // Every address-credential kind (ADDRESS, ADDRESS_V2 from protocol 30, ADDRESS_WITH_DELEGATES).
      const info = inspectAuthEntry(entry);
      if (info.credentialType === 'sourceAccount' || !info.address) continue;
      if (info.address !== source) signers.add(info.address);
    }
  }
  return [...signers];
}
