import type { ContractKind } from '@/marketplace/stellar/v2/contracts-v2';

/** A transaction the network confirmed. */
export interface SentTransaction {
  hash: string;
  contract: ContractKind;
  function: string;
  /** What the contract returned, or null. */
  result: unknown;
  tx_url: string;
}
