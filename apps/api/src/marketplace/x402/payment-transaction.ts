import { createHash } from 'node:crypto';
import {
  Address,
  buildAuthorizationEntryPreimage,
  FeeBumpTransaction,
  inspectAuthEntry,
  Keypair,
  type Operation,
  scValToNative,
  StrKey,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from '@stellar/stellar-sdk';

/**
 * Verification of an x402 payment sent as a signed transaction (the "exact" scheme on Stellar): a USDC
 * `transfer(from, to, amount)` the payer signed. Everything is read from the signed bytes, never from the
 * header around them or a facilitator's answer:
 *
 * - the token contract, the recipient and the amount are the arguments of the signed call;
 * - the payer's signature is checked over the payload for THIS network (the Soroban auth preimage and the
 *   transaction hash both include the network id, the SHA-256 of the passphrase), so a payment signed for
 *   testnet does not verify on mainnet and the reverse;
 * - the signed invocation must be exactly the transfer the transaction performs.
 */
export class PaymentTransactionError extends Error {
  override name = 'PaymentTransactionError';
}

export interface VerifiedTransfer {
  payer: string;
  to: string;
  amount: bigint;
  hash: string;
  tx: Transaction;
}

export interface PaymentExpectations {
  passphrase: string;
  /** The USDC Stellar Asset Contract the payment must use. */
  token: string;
  payTo: string;
  /** The least the transfer may move, in base units (7 decimals). */
  minAmount: bigint;
  /** When given, an auth signature that expires at or before this ledger is refused. */
  currentLedger?: number;
}

function sameInvocation(a: xdr.SorobanAuthorizedInvocation, contract: string, fn: string, args: xdr.ScVal[]): boolean {
  const fnArm = a.function;
  if (fnArm.type !== 'sorobanAuthorizedFunctionTypeContractFn') return false;
  const call = fnArm.contractFn;
  if (Address.fromScAddress(call.contractAddress).toString() !== contract) return false;
  if (String(call.functionName) !== fn) return false;
  if (call.args.length !== args.length) return false;
  return call.args.every((arg, i) => arg.toXDR('base64') === args[i]!.toXDR('base64'));
}

export function verifyPaymentTransaction(signedXdr: string, expect: PaymentExpectations): VerifiedTransfer {
  let envelope: Transaction | FeeBumpTransaction;
  try {
    envelope = TransactionBuilder.fromXDR(signedXdr, expect.passphrase);
  } catch {
    throw new PaymentTransactionError('The payment is not a transaction envelope');
  }
  if (envelope instanceof FeeBumpTransaction) throw new PaymentTransactionError('Fee-bump payments are not accepted');
  const tx = envelope;
  if (tx.operations.length !== 1) throw new PaymentTransactionError('The payment must hold exactly one operation');
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new PaymentTransactionError('The payment must be a token transfer');
  }
  const call = op.func.invokeContract;
  const token = Address.fromScAddress(call.contractAddress).toString();
  if (token !== expect.token) throw new PaymentTransactionError(`The payment uses token ${token}, not USDC`);
  if (String(call.functionName) !== 'transfer' || call.args.length !== 3) {
    throw new PaymentTransactionError('The payment must call transfer(from, to, amount)');
  }
  let from: string;
  let to: string;
  let amount: bigint;
  try {
    from = String(scValToNative(call.args[0]!));
    to = String(scValToNative(call.args[1]!));
    const raw: unknown = scValToNative(call.args[2]!);
    if (typeof raw !== 'bigint' || call.args[2]!.type !== 'scvI128') throw new Error('amount');
    amount = raw;
  } catch {
    throw new PaymentTransactionError('The transfer arguments are malformed');
  }
  if (to !== expect.payTo) throw new PaymentTransactionError('The payment goes to a different recipient');
  if (amount < expect.minAmount) {
    throw new PaymentTransactionError(`The payment moves ${amount} units, less than the ${expect.minAmount} quoted`);
  }
  if (!StrKey.isValidEd25519PublicKey(from)) throw new PaymentTransactionError('The payer must be a G... account');

  const payer = Keypair.fromPublicKey(from);
  const entries = op.auth ?? [];
  const ownEntry = entries.find((entry) => inspectAuthEntry(entry).address === from);
  if (ownEntry) {
    const info = inspectAuthEntry(ownEntry);
    // ADDRESS and ADDRESS_V2 (protocol 30) carry the payer's own signature; delegated authorization is not taken.
    if (info.credentialType !== 'address' && info.credentialType !== 'addressV2') {
      throw new PaymentTransactionError('The payer’s authorization must be signed by the payer itself');
    }
    if (!sameInvocation(info.invocation, token, 'transfer', call.args) || info.invocation.subInvocations.length) {
      throw new PaymentTransactionError('The payer signed a different invocation than the transfer');
    }
    const expiration = info.signatureExpirationLedger ?? 0;
    if (expect.currentLedger !== undefined && expiration <= expect.currentLedger) {
      throw new PaymentTransactionError('The payer’s authorization has expired');
    }
    const payload = createHash('sha256')
      .update(buildAuthorizationEntryPreimage(ownEntry, expiration, expect.passphrase).toXDR())
      .digest();
    const signatures = info.signers[0]?.signatures ?? [];
    const valid = signatures.some((sig) => sig.publicKey === from && payer.verify(payload, Buffer.from(sig.signature)));
    if (!valid) throw new PaymentTransactionError('The payer’s authorization is not signed for this network');
  } else {
    // Source-account credentials: the payer is the transaction source and its envelope signature covers the call.
    const sourceAuth = entries.some((entry) => inspectAuthEntry(entry).credentialType === 'sourceAccount');
    if (!sourceAuth || tx.source !== from) {
      throw new PaymentTransactionError('The transfer is not authorized by the payer');
    }
    const hash = tx.hash();
    const valid = tx.signatures.some((sig) => {
      try {
        return payer.verify(hash, sig.signature);
      } catch {
        return false;
      }
    });
    if (!valid) throw new PaymentTransactionError('The transaction is not signed by the payer for this network');
  }
  return { payer: from, to, amount, hash: Buffer.from(tx.hash()).toString('hex'), tx };
}
