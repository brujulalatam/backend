import type { Settlement } from '@/marketplace/x402/settlements';
import type { SettlementStatus } from '@/modules/hires/hires.interfaces';

export interface TeamMember {
  agent: string;
  account: string;
  capabilities: string[];
}

export interface TeamStep {
  id: string;
  agent: string;
  action: string;
  /** The steps that have to end first. */
  depends_on: string[];
  /** What the agent wrote, once it did. */
  output: string | null;
}

/** Several agents on one job, as their client sees it. */
export interface Team {
  task_id: string;
  task: string;
  status: string;
  members: TeamMember[];
  steps: TeamStep[];
  /** The steps by turns: the ones of a turn do not wait for each other. */
  rounds: string[][];
  /** Everything they wrote, together, or null until they finish. */
  output: string | null;
  estimated_cost_usdc: string;
  budget_ceiling_usdc: string;
  deadline_unix: number;
  settlement_status: SettlementStatus;
}

export interface TeamShare {
  account: string;
  amount_usdc: string;
}

export interface TeamSettlement extends Team {
  settlement: (Settlement & { shares: TeamShare[] }) | null;
}

/** The team as it is kept with the task. */
export interface TeamRecord {
  team: { handle: string; public_key: string; capabilities: string[] }[];
  sub_tasks: { id: string; agent_handle: string; action: string; depends_on: string[] }[];
  execution_plan: string[][];
  result: Record<string, string> | null;
  estimated_cost: number;
  budget_ceiling: number;
}
