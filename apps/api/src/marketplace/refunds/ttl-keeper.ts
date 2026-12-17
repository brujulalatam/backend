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
    let liveUntil: number;
    let current: number;
    try {
      [liveUntil, current] = await options.ttlFetcher(contractId);
    } catch {
      failed += 1;
      continue;
    }
    if (!shouldExtend(liveUntil, current, options.thresholdLedgers)) {
      skipped += 1;
      continue;
    }
    let ok: boolean;
    try {
      ok = await options.ttlExtender(contractId, options.extendToLedgers);
    } catch {
      failed += 1;
      continue;
    }
    if (ok) extended += 1;
    else failed += 1;
  }
  return { checked: options.contracts.length, extended, skipped, failed };
}
