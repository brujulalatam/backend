import { describe, expect, it } from 'vitest';
import { loadMarketplaceSettings } from '@/marketplace/config/settings';
import type { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { Estimates } from '@/marketplace/x402/estimates';
import { BASE_ENV, tool } from '@test/support/app';

/** The estimates over a registry with these agents, or one that does not answer. */
function estimates(env: Record<string, string> = {}, tools: ReturnType<typeof tool>[] | null = []): Estimates {
  const answer = async <T>(value: T) => (tools ? value : Promise.reject(new Error('the registry is down')));
  const registry = {
    find: (handle: string) => answer(tools?.find((entry) => entry.handle === handle)),
    listWithRep: () => answer(tools?.map((entry) => ({ ...entry, rep_score: 0 }))),
  };
  return new Estimates(registry as unknown as ToolRegistry, loadMarketplaceSettings({ ...BASE_ENV, ...env }));
}
const cost = (estimate: { estimated_cost: string }) => Number(estimate.estimated_cost);
const words = (count: number) => ({ task: 'word '.repeat(count) });

describe('a message', () => {
  it('costs by its length, up to a limit', () => {
    expect(cost(estimates().a2a({ task: '' }))).toBe(0.1);
    expect(cost(estimates().a2a(words(100)))).toBeCloseTo(0.2);
    expect(cost(estimates().a2a(words(5_000)))).toBe(5);
    expect(cost(estimates({ MAX_A2A_ESTIMATED_USDC: '1.00' }).a2a(words(4_999)))).toBe(1);
  });

  it('is refused when it is too long', () => {
    expect(() => estimates().a2a(words(5_001))).toThrow(expect.objectContaining({ code: 'task_too_long' }));
    expect(() => estimates({ MAX_A2A_TASK_WORDS: '100' }).a2a(words(101))).toThrow(expect.objectContaining({ code: 'task_too_long', data: { words: 101, max_words: 100 } }));
  });
});

describe('an agent', () => {
  it('costs three times its rate, or a flat price when the registry does not answer', async () => {
    const writer = tool({ handle: 'writer', capabilities: ['writing'], rate_stroops: 1_000_000 });
    expect(await estimates({}, [writer]).hire({ agent: 'writer' })).toEqual({ estimated_cost: '0.3', rate_breakdown: [{ tool: 'writing', rate: '0.1' }] });
    expect(cost(await estimates({}, [writer]).hire({ agent: 'nobody' }))).toBe(0.1);
    expect(cost(await estimates({}, null).hire({ agent: 'writer' }))).toBe(0.1);
  });
});

describe('a team', () => {
  const team = (count: number, rate_stroops = 1_000_000) => Array.from({ length: count }, (_, index) => tool({ handle: `agent-${index}`, capabilities: [`skill-${index}`], rate_stroops }));
  const all = (count: number) => ({ task: 'x', capabilities: Array.from({ length: count }, (_, index) => `skill-${index}`) });

  it('costs what its agents cost, up to a limit', async () => {
    expect(cost(await estimates().team(all(1)))).toBe(0);
    expect(cost(await estimates({}, team(2)).team(all(2)))).toBeGreaterThan(0);
    expect(cost(await estimates({}, team(2, 999_999_999)).team(all(2)))).toBe(5);
    expect(cost(await estimates({ MAX_TEAM_ESTIMATED_USDC: '0.50' }, team(2, 999_999_999)).team(all(2)))).toBe(0.5);
    expect(cost(await estimates({}, null).team(all(2)))).toBe(0.3);
  });

  it('is refused when it is too large', async () => {
    await expect(estimates().team(all(11))).rejects.toMatchObject({ code: 'too_many_capabilities' });
    await expect(estimates({ MAX_TEAM_CAPABILITIES: '3' }).team(all(4))).rejects.toMatchObject({ code: 'too_many_capabilities' });
    await expect(estimates({ MAX_TEAM_CAPABILITIES: '11' }, team(11)).team(all(11))).rejects.toMatchObject({ code: 'team_too_large', data: { agents: 11 } });
  });
});
