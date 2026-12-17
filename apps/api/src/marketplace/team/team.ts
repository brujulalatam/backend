import { compareCodePoints, pyRound, RuntimeError } from '@/marketplace/common/py';

/**
 * Team composition and planning. Port of `research_agent.team` and
 * `research_agent.hire._match_capabilities`.
 */
export interface AgentInfo {
  handle: string;
  public_key: string;
  capabilities: string[];
  rate_stroops: number;
  rep_score: number;
}

export interface SubTask {
  id: string;
  agent_handle: string;
  action: string;
  depends_on: string[];
  estimated_calls: number;
}

export function agentInfo(
  handle: string,
  publicKey: string,
  capabilities: string[],
  rateStroops: number,
  repScore = 0,
): AgentInfo {
  return { handle, public_key: publicKey, capabilities, rate_stroops: rateStroops, rep_score: repScore };
}

export function subTask(
  id: string,
  agentHandle: string,
  action: string,
  options: { dependsOn?: string[]; estimatedCalls?: number } = {},
): SubTask {
  return {
    id,
    agent_handle: agentHandle,
    action,
    depends_on: options.dependsOn ?? [],
    estimated_calls: options.estimatedCalls ?? 1,
  };
}

/** True if any required capability is among the agent's (case-insensitive). */
export function matchCapabilities(agentCaps: string[], required: string[]): boolean {
  const agentSet = new Set(agentCaps.map((c) => c.toLowerCase()));
  return required.some((r) => agentSet.has(r.toLowerCase()));
}

interface RegistryAgent {
  handle: string;
  agent?: string;
  capabilities?: string[];
  rate_stroops?: number;
  rep_score?: number;
}

/** Pick the highest-REP agent per capability; one slot per agent. */
export function composeTeam(requiredCapabilities: string[], registryAgents: RegistryAgent[]): AgentInfo[] {
  const team = new Map<string, AgentInfo>();
  for (const cap of requiredCapabilities) {
    const wanted = cap.toUpperCase();
    const candidates = registryAgents.filter((a) => (a.capabilities ?? []).some((c) => c.toUpperCase() === wanted));
    if (!candidates.length) continue;
    let best = candidates[0] as RegistryAgent;
    for (const candidate of candidates.slice(1)) {
      if ((candidate.rep_score ?? 0) > (best.rep_score ?? 0)) best = candidate;
    }
    if (!team.has(best.handle)) {
      team.set(
        best.handle,
        agentInfo(best.handle, best.agent ?? '', best.capabilities ?? [], best.rate_stroops ?? 0, best.rep_score ?? 0),
      );
    }
  }
  return [...team.values()];
}

function buildAgentAction(task: string, capabilities: string[]): string {
  const caps = capabilities.map((c) => c.toLowerCase());
  const any = (...keys: string[]) => keys.some((k) => caps.includes(k));
  if (any('web_search', 'search', 'web_read')) return `Search the web for: ${task}`;
  if (any('pdf', 'ocr', 'extraction')) return `Extract and analyze documents about: ${task}`;
  if (any('synthesis', 'summarize', 'summarization')) return `Synthesize findings about: ${task}`;
  if (any('write', 'content', 'blog')) return `Write a report on: ${task}`;
  if (any('review', 'critique')) return `Review and critique: ${task}`;
  if (any('research', 'analysis')) return `Research: ${task}`;
  if (any('trend', 'monitoring')) return `Analyze trends in: ${task}`;
  return task;
}

/** One sub-task per distinct capability set; the last one depends on all the others. */
export function decomposeTask(taskDescription: string, team: AgentInfo[]): SubTask[] {
  const subTasks: SubTask[] = [];
  const seen = new Set<string>();
  team.forEach((agent, index) => {
    const key = JSON.stringify([...agent.capabilities].sort(compareCodePoints));
    if (seen.has(key)) return;
    seen.add(key);
    subTasks.push(
      subTask(`subtask-${index}`, agent.handle, buildAgentAction(taskDescription, agent.capabilities), {
        dependsOn: [],
        estimatedCalls: Math.max(1, agent.capabilities.length),
      }),
    );
  });
  if (subTasks.length > 1) {
    (subTasks[subTasks.length - 1] as SubTask).depends_on = subTasks.slice(0, -1).map((st) => st.id);
  }
  return subTasks;
}

/** `[estimated_usdc, ceiling_usdc]` with the `BUDGET_MARGIN` (default 1.5). */
export function estimateTeamCost(subTasks: SubTask[], team: AgentInfo[]): [number, number] {
  const rates = new Map(team.map((a) => [a.handle, a.rate_stroops]));
  const margin = Number(process.env.BUDGET_MARGIN ?? '1.5');
  let totalStroops = 0;
  for (const st of subTasks) totalStroops += (rates.get(st.agent_handle) ?? 0) * st.estimated_calls;
  const estimated = totalStroops / 10_000_000;
  return [estimated, pyRound(estimated * margin, 7)];
}

/** Topological rounds of sub-tasks that can run in parallel. */
export function buildExecutionPlan(subTasks: SubTask[]): SubTask[][] {
  const taskMap = new Map(subTasks.map((st) => [st.id, st]));
  const completed = new Set<string>();
  const remaining = new Set(taskMap.keys());
  const rounds: SubTask[][] = [];
  while (remaining.size) {
    const ready = [...remaining].filter((id) => (taskMap.get(id) as SubTask).depends_on.every((dep) => completed.has(dep)));
    if (!ready.length) {
      throw new RuntimeError(
        `Circular dependency detected in sub-tasks: {${[...remaining].map((id) => `'${id}'`).join(', ')}}`,
      );
    }
    rounds.push(ready.map((id) => taskMap.get(id) as SubTask));
    for (const id of ready) {
      completed.add(id);
      remaining.delete(id);
    }
  }
  return rounds;
}
