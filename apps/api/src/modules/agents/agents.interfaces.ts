import type { ChainEvent } from '@/modules/shared/contract-call';

export interface Reputation {
  completed: number;
  refunded: number;
  disputed: number;
}

/** An agent as its contract has it. */
export interface Agent {
  handle: string;
  owner: string;
  payout: string;
  delivery_key: string;
  max_price_usdc: string;
  arbiters: string[];
  url: string;
  capabilities: string[];
  model_tier: string;
  max_tokens: number;
  active: boolean;
  registered_at: number;
  updated_at: number;
  reputation: Reputation;
}

export interface AgentDetail extends Agent {
  events: ChainEvent[];
}

/** What the owner decides about an agent. */
export interface AgentProfile {
  payout: string;
  delivery_key: string;
  max_price_usdc: string;
  arbiters: string[];
  url: string;
  capabilities: string[];
  model_tier: string;
  max_tokens: number;
}

/** The agent as the contract answers it. */
export interface AgentRecord extends Omit<Agent, 'max_price_usdc' | 'registered_at' | 'updated_at' | 'reputation'> {
  max_price: bigint;
  registered_at: bigint;
  updated_at: bigint;
}
