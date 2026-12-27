import { Inject, Injectable } from '@nestjs/common';
import type { Person } from '@brujula/code-review';
import { ApiError } from '@brujula/http';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';
import type { PlanInput, PlanResult, RevisionInput } from '@/modules/plans/plans.interfaces';

/** A plan is one long generation (about ninety seconds on a free model, plus one retry). */
const TIMEOUT_SECONDS = 300;
const WINDOW_MS = 60 * 60 * 1000;

interface PlannerAnswer {
  result?: Partial<PlanResult> & { error?: string };
  error?: string;
  message?: string;
}

@Injectable()
export class PlansService {
  /** When each person asked for a plan in the last hour, by GitHub id. In memory: a restart forgives. */
  private readonly recent = new Map<number, number[]>();

  constructor(
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  create(person: Person, input: PlanInput): Promise<PlanResult> {
    return this.ask(person, 'plan', { ...input });
  }

  revise(person: Person, input: RevisionInput): Promise<PlanResult> {
    return this.ask(person, 'revise', { ...input });
  }

  private async ask({ user }: Person, operation: 'plan' | 'revise', input: Record<string, unknown>): Promise<PlanResult> {
    this.countOne(user.id);
    // The paid key when there is one, the free one otherwise: this is the product calling its own agent.
    const key = process.env.AUTH_PAID_KEY || process.env.AUTH_FREE_KEY || '';
    const url = `${(process.env.MCP_META_URL || 'http://127.0.0.1:9876').replace(/\/$/, '')}/v1/execute`;
    const response = await fetchWithTimeout(
      this.chain.fetch,
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) },
        body: JSON.stringify({ tool: `pm-planner.${operation}`, arguments: input, timeout: TIMEOUT_SECONDS - 20 }),
      },
      TIMEOUT_SECONDS,
    ).catch((cause: Error) => {
      throw new ApiError(cause.name === 'AbortError' ? 'agent_timeout' : 'agent_failed', { cause });
    });
    const answer = (await response.json().catch(() => null)) as PlannerAnswer | null;
    // The agent's own failures arrive with a 200 and `error`, at one level or the other.
    const reason = answer?.error ?? answer?.result?.error ?? (response.ok ? null : (answer?.message ?? `it answered ${response.status}`));
    if (reason) throw new ApiError('agent_failed', { data: { reason: String(reason) } });
    if (!answer?.result?.plan) throw new ApiError('agent_failed', { data: { reason: 'it answered without a plan' } });
    return { plan: answer.result.plan, skipped_files: answer.result.skipped_files ?? [] };
  }

  /** Counts this plan, or refuses it when the person had all of this hour's. */
  private countOne(userId: number): void {
    const now = Date.now();
    const plans = (this.recent.get(userId) ?? []).filter((at) => at > now - WINDOW_MS);
    if (plans.length >= this.settings.pmPlansPerHour) {
      const retryAfter = Math.max(1, Math.ceil((plans[0]! + WINDOW_MS - now) / 1000));
      throw new ApiError('plan_limit_reached', { retryAfter, data: { plans_per_hour: this.settings.pmPlansPerHour } });
    }
    this.recent.set(userId, [...plans, now]);
    if (this.recent.size > 5_000) {
      for (const [id, times] of this.recent) if (times.at(-1)! <= now - WINDOW_MS) this.recent.delete(id);
    }
  }
}
