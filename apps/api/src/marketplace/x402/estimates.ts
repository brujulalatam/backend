import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import { pyFloatStr, pyRound, pySplit } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { stroopsToXlm, ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { composeTeam, decomposeTask, estimateTeamCost } from '@/marketplace/team/team';
import type { Estimate } from '@/marketplace/x402/x402.service';

/**
 * Cost estimators behind the x402 quotes (`_estimate_*_cost` in `server.py`).
 * An estimator that throws makes the gate fall back to the flat price.
 */
export type EstimateKind = 'hire' | 'debate' | 'a2a' | 'team';

type Body = Record<string, unknown>;

@Injectable()
export class Estimates {
  constructor(
    private readonly registry: ToolRegistry,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  estimate(kind: EstimateKind, body: unknown): Promise<Estimate> {
    const record = body && typeof body === 'object' && !Array.isArray(body) ? (body as Body) : null;
    if (!record) return Promise.reject(new Error('body is not an object'));
    switch (kind) {
      case 'hire':
        return this.hire(record);
      case 'debate':
        return Promise.resolve(this.debate());
      case 'a2a':
        return Promise.resolve(this.a2a(record));
      case 'team':
        return this.team(record);
    }
  }

  /** Registry rate × ~3 tool calls; "0.10" when the agent or the registry is unavailable. */
  async hire(body: Body): Promise<Estimate> {
    const tool = await this.registry.find(String(body.agent ?? '')).catch(() => undefined);
    if (!tool) return { estimated_cost: '0.10', rate_breakdown: [] };
    const rateXlm = stroopsToXlm(tool.rate_stroops);
    return {
      estimated_cost: pyFloatStr(pyRound(rateXlm * 3, 7)),
      rate_breakdown: tool.capabilities.map((cap) => ({ tool: cap, rate: pyFloatStr(rateXlm) })),
    };
  }

  /** Flat rate for architecture debates (~4 agents, ~24 LLM calls). */
  debate(): Estimate {
    return { estimated_cost: '0.25', rate_breakdown: [{ tool: 'adr-moderator.debate', rate: '0.25' }] };
  }

  /** By task length: 0.10 + 0.001 per word, capped; refused past the word cap. */
  a2a(body: Body): Estimate {
    const task = body.task ?? '';
    const wordCount = typeof task === 'string' ? pySplit(task).length : 0;
    if (typeof task !== 'string') throw new TypeError('task is not a string');
    const cap = this.settings.maxA2aTaskWords;
    if (wordCount > cap) throw new ApiError('task_too_long', { data: { words: wordCount, max_words: cap } });
    const raw = 0.1 + wordCount * 0.001;
    const estimated = pyRound(Math.min(raw, this.settings.maxA2aEstimatedUsdc), 7);
    return {
      estimated_cost: pyFloatStr(estimated),
      rate_breakdown: [{ tool: 'a2a-execution', rate: pyFloatStr(estimated) }],
    };
  }

  /** Registry rates for the composed team, capped; refused past the capability or team-size caps. */
  async team(body: Body): Promise<Estimate> {
    const capabilities = Array.isArray(body.capabilities) ? (body.capabilities as unknown[]) : [];
    if (body.capabilities !== undefined && !Array.isArray(body.capabilities)) throw new TypeError('capabilities is not a list');
    if (capabilities.length > this.settings.maxTeamCapabilities) {
      throw new ApiError('too_many_capabilities', { data: { max_capabilities: this.settings.maxTeamCapabilities } });
    }
    const tools = await this.registry.listWithRep().catch(() => null);
    if (!tools) return { estimated_cost: '0.30', rate_breakdown: [] };
    const team = composeTeam(capabilities.map(String), tools);
    if (team.length > this.settings.maxTeamAgents) {
      throw new ApiError('team_too_large', { data: { agents: team.length, max_agents: this.settings.maxTeamAgents } });
    }
    const [estimated] = estimateTeamCost(decomposeTask(String(body.task ?? ''), team), team);
    return {
      estimated_cost: pyFloatStr(pyRound(Math.min(estimated, this.settings.maxTeamEstimatedUsdc), 7)),
      rate_breakdown: team.map((agent) => ({
        agent: agent.handle,
        capabilities: agent.capabilities,
        rate: pyFloatStr(stroopsToXlm(agent.rate_stroops)),
      })),
    };
  }
}
