import {
  Account,
  Address,
  authorizeInvocation,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { HttpError } from '@/marketplace/http/errors';
import { PaymentTransactionError, verifyPaymentTransaction } from '@/marketplace/x402/payment-transaction';
import { quoteToUnits } from '@/marketplace/x402/x402.service';
import { x402Unit } from '@test/marketplace/auth/helpers';

/**
 * The "exact" x402 scheme: a signed USDC transfer verified from its own bytes. Amount, recipient and token are
 * the signed call's arguments, and the payer's signature only verifies for the network it was made for.
 */
const USDC = 'CDUQPQI6SCMDBWK4ZKBMJGMGSJHHO5ARKDW45M7GJSEFNC44RUPD2WJQ';
const OTHER_TOKEN = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const PAY_TO = 'CAMPNA3TNE23UYM5WSTXHQWA5HGU7HL6M2T64R5VNQT5PJS6UBIXOCCO';
const LEDGER = 1_000;

function transferArgs(from: string, to: string, amount: bigint): xdr.ScVal[] {
  return [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' })];
}

function invocation(token: string, args: xdr.ScVal[]): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(token).toScAddress(), functionName: 'transfer', args }),
    ),
    subInvocations: [],
  });
}

interface PaymentOptions {
  payer?: Keypair;
  /** The fee payer and envelope signer; the payer by default. */
  source?: Keypair;
  token?: string;
  to?: string;
  amount?: bigint;
  /** What the payer's authorization covers, when it differs from the call (a tampered transaction). */
  signedAmount?: bigint;
  passphrase?: string;
  /** `source`: the payer authorizes as the transaction source instead of with an auth entry. */
  credentials?: 'address' | 'source';
  validUntil?: number;
}

async function payment(options: PaymentOptions = {}): Promise<string> {
  const payer = options.payer ?? Keypair.random();
  const source = options.source ?? payer;
  const token = options.token ?? USDC;
  const to = options.to ?? PAY_TO;
  const amount = options.amount ?? 4_500_000n;
  const passphrase = options.passphrase ?? Networks.TESTNET;
  const args = transferArgs(payer.publicKey(), to, amount);
  let auth: xdr.SorobanAuthorizationEntry[];
  if (options.credentials === 'source') {
    auth = [
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: invocation(token, args),
      }),
    ];
  } else {
    const signedArgs = transferArgs(payer.publicKey(), to, options.signedAmount ?? amount);
    auth = [
      await authorizeInvocation({
        signer: payer,
        validUntilLedgerSeq: options.validUntil ?? LEDGER + 100,
        invocation: invocation(token, signedArgs),
        networkPassphrase: passphrase,
      }),
    ];
  }
  const tx = new TransactionBuilder(new Account(source.publicKey(), '41'), { fee: '1000', networkPassphrase: passphrase })
    .addOperation(Operation.invokeContractFunction({ contract: token, function: 'transfer', args, auth }))
    .setTimeout(300)
    .build();
  tx.sign(source);
  return tx.toXDR();
}

const expectTestnet = { passphrase: Networks.TESTNET, token: USDC, payTo: PAY_TO, minAmount: 4_500_000n, currentLedger: LEDGER };

describe('verifyPaymentTransaction', () => {
  it('reads payer, recipient and amount from a payer-signed transfer', async () => {
    const payer = Keypair.random();
    const verified = verifyPaymentTransaction(await payment({ payer, amount: 5_000_000n }), expectTestnet);
    expect(verified.payer).toBe(payer.publicKey());
    expect(verified.to).toBe(PAY_TO);
    expect(verified.amount).toBe(5_000_000n);
    expect(verified.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts a transfer authorized as the transaction source', async () => {
    const payer = Keypair.random();
    const verified = verifyPaymentTransaction(await payment({ payer, credentials: 'source' }), expectTestnet);
    expect(verified.payer).toBe(payer.publicKey());
  });

  it('accepts a payer-signed transfer whose fees someone else pays', async () => {
    const payer = Keypair.random();
    const verified = verifyPaymentTransaction(await payment({ payer, source: Keypair.random() }), expectTestnet);
    expect(verified.payer).toBe(payer.publicKey());
  });

  it('refuses a testnet payment presented on mainnet', async () => {
    const xdrTestnet = await payment();
    expect(() => verifyPaymentTransaction(xdrTestnet, { ...expectTestnet, passphrase: Networks.PUBLIC })).toThrow(
      /not signed for this network/,
    );
    const asSource = await payment({ credentials: 'source' });
    expect(() => verifyPaymentTransaction(asSource, { ...expectTestnet, passphrase: Networks.PUBLIC })).toThrow(
      /not signed by the payer for this network/,
    );
  });

  it('refuses a transaction whose amount differs from what the payer signed', async () => {
    const tampered = await payment({ amount: 90_000_000n, signedAmount: 4_500_000n });
    expect(() => verifyPaymentTransaction(tampered, expectTestnet)).toThrow(/different invocation/);
  });

  it('refuses less than the quote', async () => {
    const short = await payment({ amount: 4_499_999n });
    expect(() => verifyPaymentTransaction(short, expectTestnet)).toThrow(PaymentTransactionError);
  });

  it('refuses another token or another recipient', async () => {
    const otherToken = await payment({ token: OTHER_TOKEN });
    expect(() => verifyPaymentTransaction(otherToken, expectTestnet)).toThrow(/not USDC/);
    const elsewhere = await payment({ to: Keypair.random().publicKey() });
    expect(() => verifyPaymentTransaction(elsewhere, expectTestnet)).toThrow(/different recipient/);
  });

  it('refuses an authorization that has expired', async () => {
    const stale = await payment({ validUntil: LEDGER });
    expect(() => verifyPaymentTransaction(stale, expectTestnet)).toThrow(/expired/);
  });

  it('refuses a source-account transfer the payer did not sign', async () => {
    const payer = Keypair.random();
    const raw = await payment({ payer, credentials: 'source' });
    const tx = TransactionBuilder.fromXDR(raw, Networks.TESTNET) as Transaction;
    tx.signatures.splice(0);
    tx.sign(Keypair.random());
    expect(() => verifyPaymentTransaction(tx.toXDR(), expectTestnet)).toThrow(/not signed by the payer/);
  });

  it('refuses something that is not a transaction', () => {
    expect(() => verifyPaymentTransaction('not-xdr', expectTestnet)).toThrow(/not a transaction/);
  });
});

describe('quoteToUnits', () => {
  it('converts quotes exactly and rounds sub-unit remainders up', () => {
    expect(quoteToUnits('0.45')).toBe(4_500_000n);
    expect(quoteToUnits('1')).toBe(10_000_000n);
    expect(quoteToUnits('0.00000001')).toBe(1n);
    expect(quoteToUnits('1e-07')).toBe(1n);
  });
});

describe('X402Service.gate with a signed transfer', () => {
  function header(transaction: string, extra: Record<string, unknown> = {}): string {
    return Buffer.from(JSON.stringify({ transaction, ...extra })).toString('base64');
  }

  it('verifies locally, sends the transaction and never asks the facilitator', async () => {
    const { chain, x402 } = x402Unit();
    const payer = Keypair.random();
    chain.rpcStub.getLatestLedger.mockResolvedValue({ sequence: LEDGER });
    chain.rpcStub.sendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'h' });
    chain.rpcStub.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
    const ctx = await x402.gate(header(await payment({ payer })), '0.45', PAY_TO, null, {});
    expect(ctx?.walletAddress).toBe(payer.publicKey());
    expect(ctx?.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(chain.rpcStub.sendTransaction).toHaveBeenCalledTimes(1);
    expect(chain.http.calls.some((c) => c.url.includes('facilitator'))).toBe(false);
  });

  it('answers 402 for a payment below the quote, without sending it', async () => {
    const { chain, x402 } = x402Unit();
    chain.rpcStub.getLatestLedger.mockResolvedValue({ sequence: LEDGER });
    const low = await payment({ amount: 1_000_000n });
    await expect(x402.gate(header(low), '0.45', PAY_TO, null, {})).rejects.toMatchObject({ status: 402 });
    expect(chain.rpcStub.sendTransaction).not.toHaveBeenCalled();
  });

  it('answers 403 when another wallet paid', async () => {
    const { chain, x402 } = x402Unit();
    chain.rpcStub.getLatestLedger.mockResolvedValue({ sequence: LEDGER });
    const signed = await payment();
    await expect(
      x402.gate(header(signed), '0.45', PAY_TO, null, { callerWallet: Keypair.random().publicKey() }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('refuses the same payment twice', async () => {
    const { chain, x402 } = x402Unit();
    chain.rpcStub.getLatestLedger.mockResolvedValue({ sequence: LEDGER });
    chain.rpcStub.sendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'h' });
    chain.rpcStub.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
    const signed = await payment();
    await x402.gate(header(signed), '0.45', PAY_TO, null, {});
    const replay = x402.gate(header(signed), '0.45', PAY_TO, null, {});
    await expect(replay).rejects.toBeInstanceOf(HttpError);
    await expect(replay).rejects.toMatchObject({ status: 403 });
  });

  it('answers 402 when the transfer fails on chain', async () => {
    const { chain, x402 } = x402Unit();
    chain.rpcStub.getLatestLedger.mockResolvedValue({ sequence: LEDGER });
    chain.rpcStub.sendTransaction.mockResolvedValue({ status: 'PENDING', hash: 'h' });
    chain.rpcStub.getTransaction.mockResolvedValue({ status: 'FAILED' });
    await expect(x402.gate(header(await payment()), '0.45', PAY_TO, null, {})).rejects.toMatchObject({ status: 402 });
  });
});
