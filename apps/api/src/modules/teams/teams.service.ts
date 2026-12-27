import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import type { PaidCall } from '@/access/paid.guard';
import { errorMessage, errorWithType, fixed7, nowSeconds, pyFloatStr, pyRound, uuidHex } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { formatOutput, formatTeamOutput } from '@/marketplace/output/format';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { type TaskRecord, TaskRecords } from '@/marketplace/store/task-records';
import { TaskStore } from '@/marketplace/store/task-store';
import { type AgentInfo, buildExecutionPlan, composeTeam, decomposeTask, estimateTeamCost } from '@/marketplace/team/team';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';
import { Settlements } from '@/marketplace/x402/settlements';
import { settlementStatusOf } from '@/modules/hires/hire-view';
import type { EventStream } from '@/modules/shared/event-stream';
import type { Team, TeamRecord, TeamSettlement } from '@/modules/teams/teams.interfaces';

/** How long a team has once it is hired. */
const TEAM_SECONDS = 600;

type TeamTask = TaskRecord & TeamRecord;

@Injectable()
export class TeamsService {
  private readonly logger = new Logger('Teams');

  constructor(
    private readonly registry: ToolRegistry,
    private readonly records: TaskRecords,
    private readonly store: TaskStore,
    private readonly escrow: EscrowClient,
    private readonly escrows: EscrowPayments,
    private readonly settlements: Settlements,
    private readonly orchestrator: Orchestrator,
    private readonly mcp: McpClient,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async create({ wallet }: PaidCall, { task, capabilities }: { task: string; capabilities: string[] }): Promise<Team> {
    const members = await this.compose(capabilities);
    const steps = decomposeTask(task, members);
    const [estimated, ceiling] = estimateTeamCost(steps, members);
    const taskId = uuidHex();
    const deadline = Math.trunc(nowSeconds()) + TEAM_SECONDS;
    const lead = members[0]!;
    const saved = await this.records.save(taskId, {
      task_id: taskId,
      wallet_address: wallet,
      task,
      agent_handle: lead.handle,
      team: members.map(({ handle, public_key, capabilities: brings }) => ({ handle, public_key, capabilities: brings })),
      sub_tasks: steps.map(({ id, agent_handle, action, depends_on }) => ({ id, agent_handle, action, depends_on })),
      execution_plan: buildExecutionPlan(steps).map((round) => round.map((step) => step.id)),
      escrow_tx: await this.lock(taskId, lead, ceiling, deadline),
      deadline_unix: deadline,
      estimated_cost: estimated,
      budget_ceiling: ceiling,
      status: 'pending',
      result: null,
      is_team: true,
    });
    return teamOf(saved as TeamTask);
  }

  async get(wallet: string, taskId: string): Promise<Team> {
    return teamOf(await this.own(wallet, taskId));
  }

  /** Everything that can refuse, before the stream opens: the caller gets a normal answer. */
  async start(wallet: string, taskId: string): Promise<TeamTask> {
    const task = await this.own(wallet, taskId);
    await this.escrows.requireVerified(task, taskId, wallet);
    if (!(await this.store.startTask(taskId))) throw new ApiError('already_started');
    return task;
  }

  async run(task: TeamTask, stream: EventStream): Promise<void> {
    const results: Record<string, string> = {};
    let delivered = 0;
    for (const [index, ids] of task.execution_plan.entries()) {
      stream.send('log', `Round ${index + 1}`, { round: index + 1, rounds: task.execution_plan.length, steps: ids });
      for (const step of task.sub_tasks.filter(({ id }) => ids.includes(id))) {
        stream.send('tool_call', `${step.agent_handle} started`, { step: step.id, agent: step.agent_handle });
        const output = await this.ask(task.task_id, step.agent_handle, step.action);
        results[step.id] = output ?? 'This agent did not deliver.';
        if (output) delivered++;
        stream.send('progress', `${step.agent_handle} ${output ? 'finished' : 'failed'}`, { step: step.id, delivered: output !== null });
      }
    }
    const status = delivered ? 'complete' : 'failed';
    await this.records.update(task.task_id, { status, context_id: task.task_id, result: results });
    if (!delivered) return stream.fail('agent_failed', { delivered, steps: task.sub_tasks.length });
    stream.send('complete', 'The team finished', { task_id: task.task_id, delivered, steps: task.sub_tasks.length });
  }

  async settle(wallet: string, taskId: string): Promise<TeamSettlement> {
    const task = await this.own(wallet, taskId);
    if (task.status !== 'complete' || !task.result) throw new ApiError('wrong_state', { data: { team_status: task.status } });
    const open = task.escrow_tx && !task.settled && this.settlements.enabled;
    const splits = open ? await this.splits(task) : [];
    const paid = await this.settlements.settleTeam(taskId, splits);
    if (!paid) return { ...teamOf(task), settlement: null };
    await this.records.update(taskId, { settled: 1 });
    const shares = splits.map(([account, stroops]) => ({ account, amount_usdc: fixed7(stroops / 10_000_000) }));
    return { ...teamOf({ ...task, settled: 1 }), settlement: { ...paid, shares } };
  }

  private async own(wallet: string, taskId: string): Promise<TeamTask> {
    const task = await this.records.load(taskId, wallet);
    if (!task?.is_team) throw new ApiError('not_found');
    return task as TeamTask;
  }

  private async compose(capabilities: string[]): Promise<AgentInfo[]> {
    const { maxTeamCapabilities, maxTeamAgents } = this.settings;
    if (capabilities.length > maxTeamCapabilities) throw new ApiError('too_many_capabilities', { data: { max_capabilities: maxTeamCapabilities } });
    const members = composeTeam(capabilities, await this.registry.listWithRep());
    if (!members.length) throw new ApiError('no_agents_for_capabilities');
    if (members.length > maxTeamAgents) throw new ApiError('team_too_large', { data: { agents: members.length, max_agents: maxTeamAgents } });
    return members;
  }

  /** The money of a team waits with its first agent. Without it the team works all the same. */
  private async lock(taskId: string, lead: AgentInfo, amount: number, deadline: number): Promise<string | null> {
    const payer = this.orchestrator.keypair();
    if (!payer) return null;
    const warn = (what: string) => (error: unknown) => {
      this.logger.warn(`${what} failed for ${taskId}: ${errorMessage(error)}`);
      return null;
    };
    void this.registry.submitClaimTask(payer, taskId, lead.handle, deadline).catch(warn('claim_task'));
    const locked = await this.escrow.createEscrow(payer, lead.public_key, pyFloatStr(amount), deadline).catch(warn('create_escrow'));
    return locked?.txHash ?? null;
  }

  private async ask(taskId: string, agent: string, action: string): Promise<string | null> {
    const answer = await this.mcp.sendA2aMessage(action, { contextId: taskId }).catch((error: unknown) => {
      this.logger.error(`${taskId}: ${agent} failed: ${errorWithType(error)}`);
      return null;
    });
    return answer?.output || null;
  }

  /** What each one's work cost, or its price when nobody measured it. */
  private async splits(task: TeamTask): Promise<[string, number][]> {
    const measured = await this.mcp.costOf(String(task.context_id ?? task.task_id));
    if (!measured) return [];
    const accounts = new Map(task.team.map(({ handle, public_key }) => [handle, public_key]));
    const real = Object.entries(measured.by_agent).filter(([handle, cost]) => accounts.has(handle) && cost > 0);
    if (real.length) return real.map(([handle, cost]) => [accounts.get(handle)!, cost]);
    const tools = await this.registry.listActiveFull();
    return tools.filter((tool) => accounts.has(tool.handle)).map((tool) => [accounts.get(tool.handle)!, tool.rate_stroops]);
  }
}

function teamOf(task: TeamTask): Team {
  const { team, sub_tasks: steps, execution_plan: rounds, result } = task;
  return {
    task_id: task.task_id,
    task: String(task.task ?? ''),
    status: String(task.status),
    members: team.map(({ handle, public_key, capabilities }) => ({ agent: handle, account: public_key, capabilities })),
    steps: steps.map(({ id, agent_handle, action, depends_on }) => ({
      id,
      agent: agent_handle,
      action,
      depends_on,
      output: result?.[id] === undefined ? null : String(formatOutput(String(result[id]))),
    })),
    rounds,
    output: result && formatTeamOutput(result, steps),
    estimated_cost_usdc: pyFloatStr(pyRound(Number(task.estimated_cost ?? 0), 7)),
    budget_ceiling_usdc: pyFloatStr(pyRound(Number(task.budget_ceiling ?? 0), 7)),
    deadline_unix: Number(task.deadline_unix ?? 0),
    settlement_status: settlementStatusOf(task),
  };
}
