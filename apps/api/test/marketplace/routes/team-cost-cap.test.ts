import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadMarketplaceSettings } from '@/marketplace/config/settings';
import type { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import * as team from '@/marketplace/team/team';
import { agentInfo, composeTeam, decomposeTask, estimateTeamCost } from '@/marketplace/team/team';
import { Estimates } from '@/marketplace/x402/estimates';
import { httpErrorOf } from '@test/marketplace/routes/helpers';

/**
 * Port of agent/tests/test_team_cost_cap.py: `_estimate_team_cost` (server.py)
 * → `Estimates.team` (x402/estimates.ts) must cap the capability count, the
 * team size and the estimated USDC. `patch.object(srv, "compose_team", ...)`
 * becomes a module mock of `@/marketplace/team/team` whose functions default
 * to the real ones.
 */
vi.mock('@/marketplace/team/team', async (importOriginal) => {
  const actual = await importOriginal<typeof team>();
  return {
    ...actual,
    composeTeam: vi.fn(actual.composeTeam),
    decomposeTask: vi.fn(actual.decomposeTask),
    estimateTeamCost: vi.fn(actual.estimateTeamCost),
  };
});

/** `patch.object(srv, "list_active_full", return_value=[])`. */
function emptyRegistry(): ToolRegistry {
  return { listActiveFull: vi.fn(async () => []), getRep: vi.fn(async () => 0) } as unknown as ToolRegistry;
}

function estimator(env: Record<string, string> = {}): Estimates {
  const settings = loadMarketplaceSettings({ STELLAR_NETWORK: 'testnet', X402_ENABLED: 'false', ...env });
  return new Estimates(emptyRegistry(), settings);
}

/** The Python `FakeAgent`: a handle, no capabilities, a rate. */
function fakeAgent(handle: string, rateStroops: number) {
  return agentInfo(handle, '', [], rateStroops);
}

afterEach(() => {
  vi.mocked(composeTeam).mockReset();
  vi.mocked(decomposeTask).mockReset();
  vi.mocked(estimateTeamCost).mockReset();
});

describe('capabilities count cap', () => {
  it('accepts a reasonable capability count', async () => {
    const result = await estimator().team({ task: 'x', capabilities: ['research'], budget_xlm: 1 });
    // An empty registry composes an empty team: the estimate is 0.0.
    expect(Number(result.estimated_cost)).toBeLessThanOrEqual(5.0);
  });

  it('rejects an oversized capability list with 413', async () => {
    const oversized = Array.from({ length: 11 }, (_, i) => `cap-${i}`);
    const error = await httpErrorOf(() => estimator().team({ task: 'x', capabilities: oversized }));
    expect(error.status).toBe(413);
    expect(String(error.detail).toLowerCase()).toContain('too many capabilities');
  });
});

describe('team size cap', () => {
  it('answers 413 when compose_team returns one agent above the cap', async () => {
    const capabilities = Array.from({ length: 10 }, (_, i) => `skill-${i}`);
    const fakeTeam = Array.from({ length: 11 }, (_, i) => fakeAgent(`agent-${i}`, 1_000_000));
    vi.mocked(composeTeam).mockReturnValueOnce(fakeTeam);
    const error = await httpErrorOf(() => estimator().team({ task: 'x', capabilities }));
    expect(error.status).toBe(413);
    expect(String(error.detail).toLowerCase()).toContain('team too large');
  });
});

describe('estimate ceiling', () => {
  it('clamps the estimate at the ceiling', async () => {
    vi.mocked(composeTeam).mockReturnValueOnce([fakeAgent('a', 999_999_999), fakeAgent('b', 999_999_999)]);
    vi.mocked(decomposeTask).mockReturnValueOnce([]);
    vi.mocked(estimateTeamCost).mockReturnValueOnce([999.0, 1500.0]);
    const result = await estimator().team({ task: 'x', capabilities: ['a', 'b'] });
    expect(Number(result.estimated_cost)).toBeLessThanOrEqual(5.0);
  });
});

describe('env override', () => {
  it('MAX_TEAM_CAPABILITIES lowers the capability cap', async () => {
    const error = await httpErrorOf(() =>
      estimator({ MAX_TEAM_CAPABILITIES: '3' }).team({ task: 'x', capabilities: ['a', 'b', 'c', 'd'] }),
    );
    expect(error.status).toBe(413);
  });

  it('MAX_TEAM_ESTIMATED_USDC lowers the ceiling', async () => {
    vi.mocked(composeTeam).mockReturnValueOnce([fakeAgent('a', 1_000_000)]);
    vi.mocked(decomposeTask).mockReturnValueOnce([]);
    vi.mocked(estimateTeamCost).mockReturnValueOnce([10.0, 15.0]);
    const result = await estimator({ MAX_TEAM_ESTIMATED_USDC: '0.50' }).team({ task: 'x', capabilities: ['a'] });
    expect(Number(result.estimated_cost)).toBeLessThanOrEqual(0.5);
  });
});
