import { Address, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';

/** What the PR-state contract keeps under one key (only the digest matters here). */
export interface RecordDigest {
  digest: string;
}

/** Reads records of the PR-state contract. Read-only: the backend never holds a Stellar secret. */
export interface RecordReader {
  read(key: Buffer): Promise<RecordDigest | null>;
}

function hex(value: unknown, length: number): string {
  if (!(value instanceof Uint8Array) || value.length !== length) throw new Error('unexpected record layout on chain');
  return Buffer.from(value).toString('hex');
}

/** The `digest` field of the contract's `PrRecord` struct (contracts/pr-state in the bot repository). */
export function parseRecordDigest(native: unknown): RecordDigest {
  if (typeof native !== 'object' || native === null) throw new Error('unexpected record layout on chain');
  return { digest: hex((native as Record<string, unknown>).digest, 32) };
}

/** `getLedgerEntries` on the contract's persistent `Record(key)` entry, through any Soroban RPC. */
export class StellarRecordReader implements RecordReader {
  private readonly server: rpc.Server;

  constructor(
    private readonly rpcUrl: string,
    private readonly contractId: string,
  ) {
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
  }

  async read(key: Buffer): Promise<RecordDigest | null> {
    const ledgerKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(this.contractId).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Record'), xdr.ScVal.scvBytes(key)]),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const response = await this.server.getLedgerEntries(ledgerKey);
    const entry = response.entries[0]?.val;
    if (!entry) return null;
    if (entry.type !== 'contractData') throw new Error('unexpected ledger entry type');
    return parseRecordDigest(scValToNative(entry.contractData.val));
  }
}
