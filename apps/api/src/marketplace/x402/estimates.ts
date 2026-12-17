import { Inject, Injectable } from '@nestjs/common';
import { pyFloatStr, pyRound, pySplit } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { HttpError } from '@/marketplace/http/errors';
import { stroopsToXlm, ToolRegistry, type ToolEntry } from '@/marketplace/stellar/tool-registry';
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
    const agentHandle = body.agent_handle ?? '';
    try {
      const tools = await this.registry.listActiveFull();
      const tool = tools.find((t) => t.handle === agentHandle);
      if (tool) {
        const rateXlm = stroopsToXlm(tool.rate_stroops);
        const estimatedCost = pyRound(rateXlm * 3, 7);
        return {
          estimated_cost: pyFloatStr(estimatedCost),
          rate_breakdown: tool.capabilities.map((cap) => ({ tool: cap, rate: pyFloatStr(rateXlm) })),
        };
      }
    } catch {
      // fall through to the flat estimate
    }
    return { estimated_cost: '0.10', rate_breakdown: [] };
  }

  /** Flat rate for architecture debates (~4 agents, ~24 LLM calls). */
  debate(): Estimate {
    return { estimated_cost: '0.25', rate_breakdown: [{ tool: 'adr-moderator.debate', rate: '0.25' }] };
  }

  /** By task length: 0.10 + 0.001 per word, capped; 413 past the word cap. */
  a2a(body: Body): Estimate {
    const task = body.task ?? '';
    const wordCount = typeof task === 'string' ? pySplit(task).length : 0;
    if (typeof task !== 'string') throw new TypeError('task is not a string');
    const cap = this.settings.maxA2aTaskWords;
    if (wordCount > cap) {
      throw new HttpError(
        413,
        `Task too long: ${wordCount} words > ${cap} cap. Override via MAX_A2A_TASK_WORDS env if you need a higher limit.`,
      );
    }
    const raw = 0.1 + wordCount * 0.001;
    const estimated = pyRound(Math.min(raw, this.settings.maxA2aEstimatedUsdc), 7);
    return {
      estimated_cost: pyFloatStr(estimated),
      rate_breakdown: [{ tool: 'a2a-execution', rate: pyFloatStr(estimated) }],
    };
  }

  /** Registry rates for the composed team, capped; 413 past the capability or team-size caps. */
  async team(body: Body): Promise<Estimate> {
    const capabilities = Array.isArray(body.capabilities) ? (body.capabilities as unknown[]) : [];
    if (body.capabilities !== undefined && !Array.isArray(body.capabilities)) throw new TypeError('capabilities is not a list');
    if (capabilities.length > this.settings.maxTeamCapabilities) {
      throw new HttpError(413, `Too many capabilities: ${capabilities.length} > ${this.settings.maxTeamCapabilities} cap. `);
    }
    try {
      const tools = await this.withRep(await this.registry.listActiveFull());
      const team = composeTeam(capabilities.map(String), tools);
      if (team.length > this.settings.maxTeamAgents) {
        throw new HttpError(413, `Team too large: ${team.length} agents > ${this.settings.maxTeamAgents} cap. `);
      }
      const subTasks = decomposeTask(String(body.task ?? ''), team);
      const [estimated] = estimateTeamCost(subTasks, team);
      const capped = Math.min(estimated, this.settings.maxTeamEstimatedUsdc);
      return {
        estimated_cost: pyFloatStr(pyRound(capped, 7)),
        rate_breakdown: team.map((a) => ({
          agent: a.handle,
          capabilities: a.capabilities,
          rate: pyFloatStr(stroopsToXlm(a.rate_stroops)),
        })),
      };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return { estimated_cost: '0.30', rate_breakdown: [] };
    }
  }

  /** Copies of the registry entries with `rep_score` looked up (0 when the lookup fails). */
  async withRep(tools: ToolEntry[]): Promise<ToolEntry[]> {
    const out: ToolEntry[] = [];
    for (const tool of tools) {
      let rep: number;
      try {
        rep = await this.registry.getRep(tool.agent);
      } catch {
        rep = 0;
      }
      out.push({ ...tool, rep_score: rep });
    }
    return out;
  }
}
