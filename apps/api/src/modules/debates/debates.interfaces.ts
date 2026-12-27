import type { Settlement } from '@/marketplace/x402/settlements';

/** A decision several agents argued about, and what it cost. */
export interface Debate {
  question: string;
  /** What the moderator wrote, as it wrote it. */
  result: Record<string, unknown>;
  escrow_task_id: string | null;
  settlement: Settlement | null;
  settlement_status: 'settled' | 'pending';
}
