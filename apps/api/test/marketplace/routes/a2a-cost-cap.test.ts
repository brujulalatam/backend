import { describe, expect, it } from 'vitest';
import { loadMarketplaceSettings } from '@/marketplace/config/settings';
import type { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { Estimates } from '@/marketplace/x402/estimates';
import { httpErrorOf } from '@test/marketplace/routes/helpers';

/**
 * Port of agent/tests/test_a2a_cost_cap.py: `_estimate_a2a_cost` (server.py)
 * → `Estimates.a2a` (x402/estimates.ts). The module constants the Python
 * tests monkeypatched (`_MAX_A2A_TASK_WORDS`, `_MAX_A2A_ESTIMATED_USDC`) are
 * the `MAX_A2A_*` env settings here.
 */
function estimator(env: Record<string, string> = {}): Estimates {
  const settings = loadMarketplaceSettings({ STELLAR_NETWORK: 'testnet', X402_ENABLED: 'false', ...env });
  return new Estimates({} as ToolRegistry, settings);
}

describe('size cap', () => {
  it('accepts a normal task', () => {
    const result = estimator().a2a({ task: 'research stellar consensus' });
    expect(Number(result.estimated_cost)).toBeGreaterThan(0);
    expect(Number(result.estimated_cost)).toBeLessThanOrEqual(5.0);
  });

  it('rejects an oversized task with 413', async () => {
    const error = await httpErrorOf(() => estimator().a2a({ task: 'word '.repeat(5001) }));
    expect(error.status).toBe(413);
    expect(String(error.detail).toLowerCase()).toContain('too long');
  });

  it('accepts a task exactly at the cap', () => {
    expect(Number(estimator().a2a({ task: 'word '.repeat(5000) }).estimated_cost)).toBeGreaterThan(0);
  });
});

describe('estimate ceiling', () => {
  it('never exceeds the ceiling, even at the size cap', () => {
    // raw formula 0.10 + 5000*0.001 = 5.10 would exceed the 5.00 ceiling
    const result = estimator().a2a({ task: 'word '.repeat(5000) });
    expect(Number(result.estimated_cost)).toBeLessThanOrEqual(5.0);
  });
});

describe('env override', () => {
  it('MAX_A2A_TASK_WORDS lowers the size cap', async () => {
    const error = await httpErrorOf(() => estimator({ MAX_A2A_TASK_WORDS: '100' }).a2a({ task: 'word '.repeat(101) }));
    expect(error.status).toBe(413);
  });

  it('MAX_A2A_ESTIMATED_USDC lowers the estimate ceiling', () => {
    // raw = 0.10 + 4.999 = 5.099, must clamp to 1.00
    const result = estimator({ MAX_A2A_ESTIMATED_USDC: '1.00' }).a2a({ task: 'word '.repeat(4999) });
    expect(Number(result.estimated_cost)).toBeLessThanOrEqual(1.0);
  });
});

describe('edge cases', () => {
  it('an empty task costs the base 0.10', () => {
    expect(Number(estimator().a2a({ task: '' }).estimated_cost)).toBe(0.1);
  });

  it('a missing task costs the base 0.10', () => {
    expect(Number(estimator().a2a({}).estimated_cost)).toBe(0.1);
  });
});
