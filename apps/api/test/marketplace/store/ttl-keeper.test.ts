// Ports agent/tests/test_ttl_keeper.py: `shouldExtend` and `runKeeperCycle`
// with stub fetchers/extenders (no live RPC).
import { expect, it } from 'vitest';
import { runKeeperCycle, shouldExtend } from '@/marketplace/refunds/ttl-keeper';

it('test_should_extend_when_ttl_below_threshold', () => {
  // 50 ledgers remaining, threshold 100: extend.
  expect(shouldExtend(150, 100, 100)).toBe(true);
});

it('test_should_skip_when_ttl_above_threshold', () => {
  // 500 ledgers remaining, threshold 100: skip.
  expect(shouldExtend(600, 100, 100)).toBe(false);
});

it('test_should_extend_when_already_expired', () => {
  expect(shouldExtend(50, 100, 100)).toBe(true);
});

it('test_should_extend_at_exact_boundary', () => {
  // Equal: not extending (only strictly below).
  expect(shouldExtend(200, 100, 100)).toBe(false);
});

it('test_cycle_extends_only_below_threshold_contracts', async () => {
  const contracts = ['CESCROW', 'CREGISTRY', 'CCOMPLIANCE'];
  const fetcherCalls: string[] = [];
  const extenderCalls: [string, number][] = [];

  const ttls: Record<string, [number, number]> = {
    CESCROW: [1100, 1000], // 100 remaining
    CREGISTRY: [5000, 1000], // 4000 remaining
    CCOMPLIANCE: [3000, 1000], // 2000 remaining
  };

  const result = await runKeeperCycle({
    contracts,
    ttlFetcher: (contractId) => {
      fetcherCalls.push(contractId);
      return ttls[contractId]!;
    },
    ttlExtender: (contractId, extendTo) => {
      extenderCalls.push([contractId, extendTo]);
      return true;
    },
    thresholdLedgers: 500,
    extendToLedgers: 10_000,
  });

  expect([...fetcherCalls].sort()).toEqual([...contracts].sort());
  expect(extenderCalls).toEqual([['CESCROW', 10_000]]);
  expect(result).toEqual({ checked: 3, extended: 1, skipped: 2, failed: 0 });
});

it('test_cycle_records_failures_without_aborting_other_contracts', async () => {
  const ttls: Record<string, [number, number]> = { A: [1100, 1000], B: [1050, 1000] }; // both need extending
  const extendCalls: string[] = [];

  const result = await runKeeperCycle({
    contracts: ['A', 'B'],
    ttlFetcher: (c) => ttls[c]!,
    ttlExtender: (c) => {
      extendCalls.push(c);
      if (c === 'A') throw new Error('RPC error');
      return true;
    },
    thresholdLedgers: 500,
    extendToLedgers: 10_000,
  });

  expect(extendCalls).toEqual(['A', 'B']);
  expect(result).toEqual({ checked: 2, extended: 1, skipped: 0, failed: 1 });
});

it('test_cycle_handles_fetcher_failure_gracefully', async () => {
  const extenderCalls: string[] = [];

  const result = await runKeeperCycle({
    contracts: ['X', 'Y'],
    ttlFetcher: () => {
      throw new Error('RPC unavailable');
    },
    ttlExtender: (c) => {
      extenderCalls.push(c);
      return true;
    },
    thresholdLedgers: 500,
    extendToLedgers: 10_000,
  });

  // Cannot read the TTL, so extends must not be attempted.
  expect(extenderCalls).toEqual([]);
  expect(result.failed).toBe(2);
  expect(result.extended).toBe(0);
});
