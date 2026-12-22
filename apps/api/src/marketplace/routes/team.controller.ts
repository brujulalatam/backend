import { Controller, Get, HttpCode, Inject, Logger, Param, Post, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import type { Keypair } from '@stellar/stellar-sdk';
import type { Request, Response } from 'express';
import {
  errorMessage,
  fixed7,
  nowSeconds,
  pyFloatStr,
  pyHead,
  pyListRepr,
  pyRound,
  pyStr,
  pyTruthy,
  uuidHex,
} from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { ApprovedWalletGuard, WalletAuthGuard, X402Gate, X402Guard } from '@/marketplace/http/guards';
import { RateLimiter } from '@/marketplace/http/rate-limiter';
import { authWallet, paymentWallet } from '@/marketplace/http/request-context';
import { validateBody } from '@/marketplace/http/validation';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { formatOutput, formatTeamOutput, sseEvent, startSse, withRep } from '@/marketplace/routes/support';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { stroopsToXlm, ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { TaskRecords } from '@/marketplace/store/task-records';
import { buildExecutionPlan, composeTeam, decomposeTask, estimateTeamCost } from '@/marketplace/team/team';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';

/**
 * Multi-agent hires: compose a team for a set of capabilities, run its
 * sub-tasks round by round over A2A (SSE), then settle per agent.
 */
const HireTeamSchema = {
  task: { type: 'str' },
  capabilities: { type: 'list[str]' },
  budget_xlm: { type: 'float' },
} as const;

type Row = Record<string, unknown>;

function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new TypeError('expected a list');
  return value as Row[];
}

@Controller('api')
@UseFilters(DetailExceptionFilter)
export class TeamController {
  private readonly logger = new Logger('marketplace');

  constructor(
    private readonly registry: ToolRegistry,
    private readonly records: TaskRecords,
    private readonly escrow: EscrowClient,
    private readonly orchestrator: Orchestrator,
    private readonly mcp: McpClient,
    private readonly limiter: RateLimiter,
    private readonly escrowPayments: EscrowPayments,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  private claimInBackground(orchestrator: Keypair, taskId: string, handle: string, deadline: number): void {
    void this.registry.submitClaimTask(orchestrator, taskId, handle, deadline).catch((error: unknown) => {
      this.logger.warn(`claim_task failed for ${taskId}: ${errorMessage(error)}`);
    });
  }

  // FastAPI answered 200 for every POST; Nest defaults to 201.
  @Post('hire-team')
  @HttpCode(200)
  @UseGuards(X402Guard)
  @X402Gate({ price: '0.30', estimate: 'team' })
  async hireTeam(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(HireTeamSchema, req.body);
    this.limiter.hit(req, 'hire-team', '3/minute');
    const maxCaps = this.settings.maxTeamCapabilities;
    if (body.capabilities.length > maxCaps) {
      throw new HttpError(413, `Too many capabilities: ${body.capabilities.length} > ${maxCaps} cap. `);
    }
    const tools = await withRep(this.registry, await this.registry.listActiveFull());
    const team = composeTeam(body.capabilities, tools);
    if (!team.length) throw new HttpError(404, `No agents found for capabilities: ${pyListRepr(body.capabilities)}`);
    const maxAgents = this.settings.maxTeamAgents;
    if (team.length > maxAgents) {
      throw new HttpError(
        413,
        `Team too large: ${team.length} agents > ${maxAgents} cap. ` +
          'Override via MAX_TEAM_AGENTS env if you need a higher limit.',
      );
    }

    const subTasks = decomposeTask(body.task, team);
    const [estimated, ceiling] = estimateTeamCost(subTasks, team);
    const plan = buildExecutionPlan(subTasks);
    const taskId = uuidHex();
    const deadline = Math.trunc(nowSeconds()) + 600;
    const lead = team[0]!;

    const payer = this.orchestrator.keypair();
    let escrowTx: string | null = null;
    if (payer) {
      try {
        escrowTx = (await this.escrow.createEscrow(payer, lead.public_key, pyFloatStr(ceiling), deadline)).txHash;
      } catch {
        escrowTx = null;
      }
      this.claimInBackground(payer, taskId, lead.handle, deadline);
    }

    const subTaskRows = subTasks.map((st) => ({
      id: st.id,
      agent_handle: st.agent_handle,
      action: st.action,
      depends_on: st.depends_on,
    }));
    const planIds = plan.map((round) => round.map((st) => st.id));
    await this.records.save(taskId, {
      task_id: taskId,
      wallet_address: paymentWallet(req),
      task: body.task,
      agent_handle: lead.handle,
      team: team.map((a) => ({ handle: a.handle, public_key: a.public_key, capabilities: a.capabilities })),
      sub_tasks: subTaskRows,
      execution_plan: planIds,
      escrow_tx: escrowTx,
      deadline_unix: deadline,
      estimated_cost: estimated,
      budget_ceiling: ceiling,
      status: 'pending',
      result: null,
      is_team: true,
    });

    return {
      task_id: taskId,
      team: team.map((a) => ({
        handle: a.handle,
        capabilities: a.capabilities,
        rate_xlm: stroopsToXlm(a.rate_stroops),
        rep_score: a.rep_score,
      })),
      sub_tasks: subTaskRows,
      execution_plan: planIds,
      estimated_cost_usdc: pyFloatStr(pyRound(estimated, 7)),
      budget_ceiling_usdc: pyFloatStr(pyRound(ceiling, 7)),
      deadline_unix: deadline,
    };
  }

  @Get('execute-team/:task_id')
  @UseGuards(WalletAuthGuard, ApprovedWalletGuard)
  async executeTeam(@Param('task_id') taskId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const wallet = authWallet(req);
    const task = await this.records.load(taskId, wallet);
    if (!task || !pyTruthy(task.is_team)) throw new HttpError(404, 'Team task not found or access denied');
    await this.escrowPayments.requireVerified(task, taskId, wallet);

    startSse(res);
    try {
      res.write(sseEvent('log', `Team execution started — ${rows(task.team).length} agents via A2A`));
    } catch (error) {
      // The original raised inside the generator before its try block.
      this.logger.error(`execute-team ${taskId}: ${errorMessage(error)}`);
      res.end();
      return;
    }
    await this.records.update(taskId, { status: 'running' });

    try {
      const results: Record<string, string> = {};
      const subTasks = rows(task.sub_tasks);
      const plan = rows(task.execution_plan) as unknown as unknown[][];
      for (let roundIdx = 0; roundIdx < plan.length; roundIdx++) {
        const ids = plan[roundIdx] as unknown[];
        const roundTasks = subTasks.filter((st) => ids.includes(st.id));
        res.write(sseEvent('log', `Round ${roundIdx + 1}: ${roundTasks.length} sub-tasks`));
        for (const st of roundTasks) {
          const handle = pyStr(st.agent_handle);
          const action = String(st.action);
          const id = String(st.id);
          res.write(sseEvent('tool_call', `[${handle}] ${pyHead(action, 80)}`));
          try {
            const a2a = await this.mcp.sendA2aMessage(action, { contextId: taskId });
            if (a2a.output) {
              results[id] = a2a.output;
              res.write(sseEvent('log', `[${handle}] Complete`));
            } else {
              results[id] = `No output (status: ${a2a.status})`;
              res.write(sseEvent('log', `[${handle}] No output`));
            }
          } catch (error) {
            results[id] = `Error: ${errorMessage(error)}`;
            res.write(sseEvent('error', `[${handle}] ${errorMessage(error)}`));
          }
        }
      }
      await this.records.update(taskId, { status: 'complete', context_id: taskId, result: results });
      const agentsUsed = [...new Set(subTasks.map((st) => st.agent_handle))];
      res.end(
        sseEvent('complete', 'Team execution complete', {
          sub_task_count: Object.keys(results).length,
          agents_used: agentsUsed,
        }),
      );
    } catch (error) {
      await this.records.update(taskId, { status: 'failed' }).catch(() => undefined);
      res.end(sseEvent('error', errorMessage(error)));
    }
  }

  @Get('result-team/:task_id')
  @UseGuards(WalletAuthGuard)
  async resultTeam(@Param('task_id') taskId: string, @Req() req: Request): Promise<Record<string, unknown>> {
    const task = await this.records.load(taskId, authWallet(req));
    if (!task || !pyTruthy(task.is_team)) throw new HttpError(404, 'Team task not found or access denied');
    if (task.status !== 'complete' || !pyTruthy(task.result)) return { status: task.status, output: null };

    let settlement: Record<string, unknown> | null = null;
    if (pyTruthy(task.escrow_tx) && !pyTruthy(task.settled)) {
      try {
        const contextId = 'context_id' in task ? task.context_id : taskId;
        const costResp = await this.mcp.get(`/v1/cost/${String(contextId)}`, 5);
        if (costResp.status === 200) {
          const costData = (await costResp.json()) as Row;
          const byAgent = (costData.by_agent ?? {}) as Record<string, number>;
          const teamMap = new Map(rows(task.team).map((a) => [a.handle, a.public_key as string]));
          const splits: [string, number][] = [];
          for (const [podName, cost] of Object.entries(byAgent)) {
            const pubKey = teamMap.get(podName);
            if (pubKey && cost > 0) splits.push([pubKey, cost]);
          }
          if (!splits.length) {
            const toolMap = new Map((await this.registry.listActiveFull()).map((t) => [t.handle, t]));
            for (const agent of rows(task.team)) {
              const tool = toolMap.get(agent.handle as string);
              if (tool) splits.push([agent.public_key as string, tool.rate_stroops]);
            }
          }
          const orchestrator = this.orchestrator.settlementKeypair();
          if (orchestrator && splits.length) {
            const settleTx = await this.escrow.settleTeamEscrow(orchestrator, taskId, splits);
            await this.records.update(taskId, { settled: 1 });
            task.settled = 1;
            const total = splits.reduce((sum, [, amount]) => sum + amount, 0);
            settlement = {
              settle_tx: settleTx,
              total_cost_stroops: total,
              total_cost_usdc: fixed7(total / 10_000_000),
              splits: splits.map(([address, amount]) => ({
                address,
                amount_stroops: amount,
                amount_usdc: fixed7(amount / 10_000_000),
              })),
              by_agent: byAgent,
            };
          }
        }
      } catch {
        // swallowed, as in the original
      }
    }

    const rawResults = ('result' in task ? task.result : {}) as Record<string, unknown>;
    const formatted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawResults)) {
      formatted[key] = typeof value === 'string' ? formatOutput(value) : value;
    }
    const subTasks = 'sub_tasks' in task ? task.sub_tasks : [];
    return {
      status: task.status,
      output: formatTeamOutput(rawResults, Array.isArray(subTasks) ? subTasks : []),
      sub_tasks: subTasks,
      results: formatted,
      team: 'team' in task ? task.team : [],
      settlement,
      settlement_status: pyTruthy(task.settled) ? 'settled' : 'pending',
      estimated_cost: task.estimated_cost ?? null,
      budget_ceiling: task.budget_ceiling ?? null,
      deadline_unix: task.deadline_unix ?? null,
    };
  }
}
