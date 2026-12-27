import {
  Address,
  FeeBumpTransaction,
  type Operation,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from '@stellar/stellar-sdk';

/**
 * Trustless Work's API answers with transactions it built. Nothing is signed, and nothing reaches a client's
 * wallet, on its word alone: the envelope has to be the one contract call that was asked for, with the same
 * arguments, and authorise nothing else.
 */
export class EnvelopeError extends Error {
  override name = 'EnvelopeError';
}

export interface ExpectedCall {
  source: string;
  /** Null for a deploy: it goes through Trustless Work's own contract, whose address it chooses. */
  contractId: string | null;
  fn: string;
  /** Throws `EnvelopeError` when an argument is not the expected one. Receives them decoded. */
  checkArgs: (args: unknown[]) => void;
  /** The only token movement the source may authorise: the deposit into the payment's contract. */
  transfer?: { token: string; to: string; amount: bigint };
}

export interface CheckedEnvelope {
  tx: Transaction;
  /** Hex. It does not change when the transaction is signed. */
  hash: string;
}

/** 5 XLM. These calls cost well under one. */
const MAX_FEE_STROOPS = 50_000_000;

function invocation(args: xdr.InvokeContractArgs): { contract: string; fn: string; args: unknown[] } {
  return {
    contract: Address.fromScAddress(args.contractAddress).toString(),
    fn: String(args.functionName),
    args: args.args.map((arg) => scValToNative(arg) as unknown),
  };
}

export function parseEnvelope(xdrText: string, passphrase: string): CheckedEnvelope {
  let tx: Transaction | FeeBumpTransaction;
  try {
    tx = TransactionBuilder.fromXDR(xdrText, passphrase);
  } catch {
    throw new EnvelopeError('Not a transaction envelope');
  }
  if (tx instanceof FeeBumpTransaction) throw new EnvelopeError('Fee-bump envelopes are not accepted');
  return { tx, hash: Buffer.from(tx.hash()).toString('hex') };
}

export function checkEnvelope(xdrText: string, passphrase: string, expected: ExpectedCall): CheckedEnvelope {
  const { tx, hash } = parseEnvelope(xdrText, passphrase);
  if (tx.source !== expected.source) throw new EnvelopeError(`The transaction's source is ${tx.source}`);
  if (tx.signatures.length) throw new EnvelopeError('The transaction is already signed');
  if (Number(tx.fee) > MAX_FEE_STROOPS) throw new EnvelopeError(`The transaction's fee is ${tx.fee} stroops`);
  if (tx.operations.length !== 1) throw new EnvelopeError('The transaction must hold exactly one operation');
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new EnvelopeError('The operation must invoke a contract function');
  }
  if (op.source && op.source !== expected.source) throw new EnvelopeError(`The operation's source is ${op.source}`);
  const call = invocation(op.func.invokeContract);
  if (expected.contractId && call.contract !== expected.contractId) {
    throw new EnvelopeError(`The transaction calls ${call.contract}`);
  }
  if (call.fn !== expected.fn) throw new EnvelopeError(`The transaction calls ${call.fn}, not ${expected.fn}`);
  expected.checkArgs(call.args);
  for (const entry of op.auth ?? []) checkAuthorization(entry, op.func.invokeContract, expected);
  return { tx, hash };
}

/** The signature also covers these: each must be this same call and, at most, the one expected transfer. */
function checkAuthorization(
  entry: xdr.SorobanAuthorizationEntry,
  root: xdr.InvokeContractArgs,
  expected: ExpectedCall,
): void {
  if (entry.credentials.type !== 'sorobanCredentialsSourceAccount') {
    throw new EnvelopeError('The transaction asks for a second signature');
  }
  const { function: authorized, subInvocations } = entry.rootInvocation;
  if (
    authorized.type !== 'sorobanAuthorizedFunctionTypeContractFn' ||
    authorized.contractFn.toXDR('base64') !== root.toXDR('base64')
  ) {
    throw new EnvelopeError('The transaction authorises another call');
  }
  if (!subInvocations.length) return;
  const [sub] = subInvocations;
  if (
    subInvocations.length > 1 ||
    !sub ||
    !expected.transfer ||
    sub.subInvocations.length ||
    sub.function.type !== 'sorobanAuthorizedFunctionTypeContractFn'
  ) {
    throw new EnvelopeError('The transaction authorises more than it should');
  }
  const transfer = invocation(sub.function.contractFn);
  const [from, to, amount] = transfer.args;
  if (
    transfer.contract !== expected.transfer.token ||
    transfer.fn !== 'transfer' ||
    transfer.args.length !== 3 ||
    from !== expected.source ||
    to !== expected.transfer.to ||
    amount !== expected.transfer.amount
  ) {
    throw new EnvelopeError('The transaction authorises a different transfer');
  }
}

/** `checkArgs` for calls whose arguments are all known in advance. */
export function exactArgs(...wanted: unknown[]): (args: unknown[]) => void {
  return (args) => {
    const index = wanted.findIndex((value, i) => args[i] !== value);
    if (args.length !== wanted.length || index !== -1) {
      throw new EnvelopeError(`Argument ${index === -1 ? wanted.length : index} is not the expected one`);
    }
  };
}
