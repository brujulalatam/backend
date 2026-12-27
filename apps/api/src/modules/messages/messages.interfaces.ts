import type { Settlement } from '@/marketplace/x402/settlements';

/** What an agent answered to one message. */
export interface MessageAnswer {
  output: string;
  /** Send it with the next message to go on with the same conversation. */
  context_id: string | null;
  agent_task_id: string;
  agent_status: string;
  escrow_task_id: string | null;
  settlement: Settlement | null;
  settlement_status: 'settled' | 'pending';
}
