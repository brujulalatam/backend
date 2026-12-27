/**
 * Soroban TTL keeper logic. Port of `research_agent.ttl_keeper`: check each
 * contract's remaining TTL (`live_until_ledger - current_ledger`) and extend
 * it when below a threshold. The original service never scheduled it (it
 * was run by hand), so neither does this port: only the logic is provided,
 * with the fetcher and extender injected.
 */
export interface KeeperResult {
  checked: number;
  extended: number;
  skipped: number;
  failed: number;
}

/** `(contractId) => [liveUntilLedger, currentLedger]`. */
export type TtlFetcher = (contractId: string) => [number, number] | Promise<[number, number]>;
/** `(contractId, extendToLedgers) => success`. */
export type TtlExtender = (contractId: string, extendToLedgers: number) => boolean | Promise<boolean>;

/** True when the remaining TTL is strictly below `threshold`. */
export function shouldExtend(liveUntilLedger: number, currentLedger: number, threshold: number): boolean {
  return liveUntilLedger - currentLedger < threshold;
}

/** Failures are counted, never raised: one bad contract must not stop the others. */
export async function runKeeperCycle(options: {
  contracts: string[];
  ttlFetcher: TtlFetcher;
  ttlExtender: TtlExtender;
  thresholdLedgers: number;
  extendToLedgers: number;
}): Promise<KeeperResult> {
  let extended = 0;
  let skipped = 0;
  let failed = 0;
  for (const contractId of options.contracts) {
    const read = async () => options.ttlFetcher(contractId);
    const extend = async () => options.ttlExtender(contractId, options.extendToLedgers);
    const ledgers = await read().catch(() => null);
    if (ledgers && !shouldExtend(...ledgers, options.thresholdLedgers)) {
      skipped += 1;
      continue;
    }
    const ok = ledgers && (await extend().catch(() => false));
    if (ok) extended += 1;
    else failed += 1;
  }
  return { checked: options.contracts.length, extended, skipped, failed };
}
