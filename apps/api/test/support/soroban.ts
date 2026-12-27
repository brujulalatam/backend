import { nativeToScVal, SorobanDataBuilder, type xdr } from '@stellar/stellar-sdk';

/** What the RPC answers to a simulation that works: enough to read a value and to assemble a transaction. */
export const simulated = (retval: xdr.ScVal = nativeToScVal(null)) => ({
  _parsed: true,
  id: '1',
  latestLedger: 1,
  events: [],
  transactionData: new SorobanDataBuilder(),
  minResourceFee: '100',
  result: { auth: [], retval },
});

/** What it answers when the contract refuses. */
export const refused = (error: string) => ({ _parsed: true, id: '1', latestLedger: 1, events: [], error });

export const i128 = (value: bigint) => nativeToScVal(value, { type: 'i128' });
